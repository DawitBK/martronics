import { Inject, Injectable, Logger } from '@nestjs/common';
import { conflict, notFound, ProblemException } from '@martronics/kit';
import { and, asc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { recordAudit } from '../common/audit.js';
import { isStaff, type Principal } from '../common/auth.js';
import { DB, type Database, type Tx } from '../db/db.module.js';
import {
  orders,
  payments,
  refunds,
  users,
  type OrderRow,
  type PaymentRow,
  type RefundReason,
  type RefundRow,
} from '../db/schema.js';
import { enqueue } from '../outbox/enqueue.js';
import type { CreatePayment, PaymentDto } from './orders.contract.js';
import {
  BadWebhookError,
  isHosted,
  PAYMENT_PROVIDER,
  type HostedPaymentProvider,
  type PaymentProvider,
  type Verification,
} from './payment-provider.js';

export const PAYMENT_OPTIONS = 'MARTRONICS_PAYMENT_OPTIONS';

export interface PaymentOptions {
  /** The storefront's public address, where a hosted provider sends the buyer back to. */
  webUrl?: string | undefined;
  /** How often open payments and refunds are looked at in the background; 0 turns it off. */
  checkMs: number;
  /** Plain http payment pages are for a provider that runs on the developer's own machine. */
  allowHttpCheckout: boolean;
}

/** A pending direct charge older than this is treated as abandoned (its caller crashed or timed out). */
const STALE_CHARGE_MINUTES = 5;
/** A hosted checkout that never got its page, because the process died in between, blocks the order this long. */
const STALE_START_MINUTES = 1;
/** After this long an unpaid hosted checkout is given up, and the next try starts a new one. */
export const CHECKOUT_HOURS = 24;
/** One payment is not asked about more often than this, however often the order page looks. */
const CHECK_PAUSE_SECONDS = 2;

/** Who the audit log names when the provider, and not a person, moved a payment. */
export const PAYMENT_SYSTEM = 'system:payments';

export const toPaymentDto = (row: PaymentRow, refund?: RefundRow | null): PaymentDto => ({
  id: row.id,
  orderId: row.orderId,
  amountMinor: row.amountMinor,
  currency: row.currency,
  method: row.method,
  status: row.status,
  failure: row.failure,
  checkoutUrl: row.status === 'pending' ? row.checkoutUrl : null,
  refund: refund
    ? { status: refund.status, amountMinor: refund.amountMinor, currency: refund.currency }
    : null,
  createdAt: row.createdAt.toISOString(),
});

type Attempt =
  | { kind: 'started'; payment: PaymentRow; order: OrderRow }
  | { kind: 'resumed'; payment: PaymentRow };

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger('Payments');

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
    @Inject(PAYMENT_OPTIONS) private readonly options: PaymentOptions,
  ) {}

  /**
   * Pay for an order. The amount is always the order total held here. The provider is called between
   * two short transactions, never inside one. A direct provider settles the payment at once; a hosted
   * one answers with the page where the buyer pays, and the payment stays pending until the provider
   * confirms it.
   */
  async pay(principal: Principal, orderId: string, input: CreatePayment): Promise<PaymentDto> {
    if (isHosted(this.provider)) {
      // The buyer may come back to "Pay" having paid, or having been declined, on the provider's page.
      await this.readable(principal, orderId, 'owner');
      const settled = await this.checkOrder(orderId);
      const paid = settled.find((p) => p.status === 'succeeded');
      if (paid) return toPaymentDto(paid);
    }
    const attempt = await this.begin(principal, orderId, input);
    if (attempt.kind === 'resumed') return toPaymentDto(attempt.payment);
    if (attempt.payment.amountMinor === 0 && isHosted(this.provider)) {
      // Nothing to pay, and no provider takes a payment of nothing.
      return (await this.settle(attempt.payment.id, this.free(attempt.payment), principal.userId))
        .payment;
    }
    return isHosted(this.provider)
      ? this.startCheckout(this.provider, attempt.payment, attempt.order)
      : this.charge(principal, attempt.payment);
  }

  async listPayments(principal: Principal, orderId: string): Promise<PaymentDto[]> {
    await this.readable(principal, orderId);
    const rows = await this.db
      .select({ payment: payments, refund: refunds })
      .from(payments)
      .leftJoin(refunds, eq(refunds.paymentId, payments.id))
      .where(eq(payments.orderId, orderId))
      .orderBy(asc(payments.createdAt), asc(payments.id));
    return rows.map((r) => toPaymentDto(r.payment, r.refund));
  }

  /** The buyer is back from the provider's page: ask the provider now instead of waiting for its webhook. */
  async check(principal: Principal, orderId: string): Promise<PaymentDto[]> {
    await this.readable(principal, orderId);
    await this.checkOrder(orderId);
    return this.listPayments(principal, orderId);
  }

  /**
   * A webhook says something happened to a payment. It is never believed: its signature must be right,
   * and even then it only names the payment that the provider is asked about. Repeats are harmless.
   * Returns the payment that was looked at.
   */
  async handleWebhook(
    providerName: string,
    rawBody: string,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<string | null> {
    const provider = this.provider;
    if (!isHosted(provider) || provider.name !== providerName) {
      throw notFound(`No payment provider "${providerName}"`);
    }
    let named: { reference: string } | null;
    try {
      named = provider.readWebhook(rawBody, headers);
    } catch (error) {
      if (!(error instanceof BadWebhookError)) throw error;
      this.logger.warn(`A ${providerName} webhook was refused: ${error.message}`);
      throw new ProblemException(400, 'bad-webhook', 'Webhook refused', error.message);
    }
    if (!named) return null;
    const [payment] = await this.db
      .select()
      .from(payments)
      .where(
        and(sql`${payments.id}::text = ${named.reference}`, eq(payments.provider, providerName)),
      );
    if (!payment) return null;
    try {
      await this.checkPayment(provider, payment);
    } catch (error) {
      this.logger.warn(`Payment ${payment.id} could not be checked: ${(error as Error).message}`);
      // The provider sends the webhook again later, and the background check looks as well.
      throw new ProblemException(
        503,
        'payment-provider-error',
        'Payment provider unavailable',
        'The payment could not be verified now',
      );
    }
    return payment.id;
  }

  /** Look at open payments nobody came back for: at first every few minutes, then less and less often. */
  async reconcile(limit = 50): Promise<number> {
    const provider = this.provider;
    if (!isHosted(provider)) return 0;
    const due = this.db
      .select({ id: payments.id })
      .from(payments)
      .where(
        and(
          eq(payments.provider, provider.name),
          or(
            eq(payments.status, 'pending'),
            // The page may still be open somewhere: a payment that arrives after we gave up is not lost.
            and(
              eq(payments.failure, 'abandoned'),
              sql`${payments.createdAt} > now() - interval '7 days'`,
            ),
          ),
          sql`coalesce(${payments.checkedAt}, ${payments.createdAt}) < now() - greatest(interval '2 minutes', (now() - ${payments.createdAt}) / 10)`,
        ),
      )
      .orderBy(asc(payments.createdAt))
      .limit(limit)
      .for('update', { skipLocked: true });
    const rows = await this.db
      .update(payments)
      .set({ checkedAt: sql`now()` })
      .where(inArray(payments.id, due))
      .returning();
    for (const row of rows) {
      await this.checkPayment(provider, row).catch((error: unknown) => {
        this.logger.warn(`Payment ${row.id} could not be checked: ${(error as Error).message}`);
      });
    }
    return rows.length;
  }

  // ------------------------------------------------------------------ starting

  private begin(principal: Principal, orderId: string, input: CreatePayment): Promise<Attempt> {
    const staleMinutes = isHosted(this.provider) ? STALE_START_MINUTES : STALE_CHARGE_MINUTES;
    return this.db.transaction(async (tx): Promise<Attempt> => {
      const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).for('update');
      if (!order || order.userId !== principal.userId) {
        throw notFound(`Order ${orderId} does not exist`);
      }
      if (order.status !== 'pending_payment') {
        throw conflict(
          'order-not-payable',
          'Order cannot be paid',
          `An order that is ${order.status} cannot be paid`,
        );
      }
      await tx
        .update(payments)
        .set({ status: 'failed', failure: 'abandoned', updatedAt: sql`now()` })
        .where(
          and(
            eq(payments.orderId, orderId),
            eq(payments.status, 'pending'),
            isNull(payments.checkoutUrl),
            sql`${payments.createdAt} < now() - make_interval(mins => ${staleMinutes})`,
          ),
        );
      const [inFlight] = await tx
        .select()
        .from(payments)
        .where(and(eq(payments.orderId, orderId), eq(payments.status, 'pending')));
      // One open page per order: going back to it cannot pay twice, a second page could.
      if (inFlight?.checkoutUrl) return { kind: 'resumed', payment: inFlight };
      if (inFlight) {
        throw conflict('payment-in-progress', 'A payment for this order is already in progress');
      }
      const [row] = await tx
        .insert(payments)
        .values({
          orderId,
          amountMinor: order.totalMinor,
          currency: order.currency,
          method: input.method,
          provider: this.provider.name,
        })
        .returning();
      return { kind: 'started', payment: row!, order };
    });
  }

  private async startCheckout(
    provider: HostedPaymentProvider,
    payment: PaymentRow,
    order: OrderRow,
  ): Promise<PaymentDto> {
    const [customer] = await this.db.select().from(users).where(eq(users.id, order.userId));
    try {
      const started = await provider.startCheckout({
        reference: payment.id,
        amountMinor: payment.amountMinor,
        currency: payment.currency,
        method: payment.method,
        orderNumber: order.number,
        customer: {
          email: customer!.email,
          firstName: customer!.firstName,
          lastName: customer!.lastName,
        },
        returnUrl: `${this.options.webUrl ?? ''}/orders/${order.id}?pay=return`,
      });
      const { protocol } = new URL(started.checkoutUrl);
      if (protocol !== 'https:' && !(protocol === 'http:' && this.options.allowHttpCheckout)) {
        throw new Error(`The payment page is not https (${protocol})`);
      }
      const [row] = await this.db
        .update(payments)
        .set({
          checkoutUrl: started.checkoutUrl,
          providerRef: started.providerRef,
          updatedAt: sql`now()`,
        })
        .where(eq(payments.id, payment.id))
        .returning();
      return toPaymentDto(row!);
    } catch (error) {
      this.logger.warn(`Checkout ${payment.id} did not start: ${(error as Error).message}`);
      // The buyer never saw a page, so nothing was paid and the next try may start at once.
      await this.db
        .update(payments)
        .set({ status: 'failed', failure: 'provider-error', updatedAt: sql`now()` })
        .where(and(eq(payments.id, payment.id), eq(payments.status, 'pending')));
      throw new ProblemException(
        502,
        'payment-provider-error',
        'Payment provider unavailable',
        'The payment could not be started and nothing was charged; try again shortly',
      );
    }
  }

  private async charge(principal: Principal, payment: PaymentRow): Promise<PaymentDto> {
    if (isHosted(this.provider)) throw new Error('A hosted provider has no direct charge');
    let result;
    try {
      result = await this.provider.charge({
        reference: payment.id,
        amountMinor: payment.amountMinor,
        currency: payment.currency,
        method: payment.method,
      });
    } catch {
      // The outcome is unknown, so the payment stays pending for reconciliation (it expires after
      // STALE_CHARGE_MINUTES, after which the customer may try again).
      throw new ProblemException(
        502,
        'payment-provider-error',
        'Payment provider unavailable',
        'The charge outcome is unknown; check your order before trying again',
      );
    }
    const outcome = await this.settle(
      payment.id,
      result.status === 'succeeded'
        ? { ...this.free(payment), providerRef: result.providerRef }
        : { status: 'failed', providerRef: result.providerRef },
      principal.userId,
    );
    if (outcome.payment.failure === 'declined') {
      throw new ProblemException(
        402,
        'payment-declined',
        'Payment declined',
        'The provider declined the charge; try another method',
        { payment: outcome.payment },
      );
    }
    if (outcome.payment.status !== 'succeeded') {
      throw conflict(
        'order-not-payable',
        'Order was cancelled during payment',
        'The charge will be refunded',
      );
    }
    return outcome.payment;
  }

  /** The full amount, taken as paid. */
  private free(payment: PaymentRow): Extract<Verification, { status: 'paid' }> {
    return {
      status: 'paid',
      amountMinor: payment.amountMinor,
      currency: payment.currency,
      providerRef: null,
    };
  }

  // ------------------------------------------------------------------ asking the provider

  /** Ask about every open payment of an order. A provider that is down changes nothing. */
  private async checkOrder(orderId: string): Promise<PaymentRow[]> {
    const provider = this.provider;
    if (!isHosted(provider)) return [];
    const open = await this.db
      .update(payments)
      .set({ checkedAt: sql`now()` })
      .where(
        and(
          eq(payments.orderId, orderId),
          eq(payments.provider, provider.name),
          eq(payments.status, 'pending'),
          or(
            isNull(payments.checkedAt),
            lt(payments.checkedAt, sql`now() - make_interval(secs => ${CHECK_PAUSE_SECONDS})`),
          ),
        ),
      )
      .returning();
    for (const row of open) {
      await this.checkPayment(provider, row).catch((error: unknown) => {
        this.logger.warn(`Payment ${row.id} could not be checked: ${(error as Error).message}`);
      });
    }
    return this.db.select().from(payments).where(eq(payments.orderId, orderId));
  }

  private async checkPayment(provider: HostedPaymentProvider, payment: PaymentRow): Promise<void> {
    const answer = await provider.verify({
      reference: payment.id,
      providerRef: payment.providerRef,
    });
    if (answer.status !== 'open') {
      await this.settle(payment.id, answer, PAYMENT_SYSTEM);
      return;
    }
    await this.db
      .update(payments)
      .set({ status: 'failed', failure: 'abandoned', updatedAt: sql`now()` })
      .where(
        and(
          eq(payments.id, payment.id),
          eq(payments.status, 'pending'),
          sql`${payments.createdAt} < now() - make_interval(hours => ${CHECKOUT_HOURS})`,
        ),
      );
  }

  /**
   * Write down what the provider said about a payment. This is the only place where an order becomes
   * paid, and it can run any number of times, in any order, for the same payment:
   *
   * - the right amount for an order that is waiting for it: the order is paid;
   * - any other money that arrived (cancelled order, second payment, wrong amount): a refund is
   *   requested, for what was really received, in the same transaction;
   * - no money: the payment failed and the order can be paid again.
   */
  private settle(
    paymentId: string,
    answer: Exclude<Verification, { status: 'open' }>,
    actor: string,
  ): Promise<{ payment: PaymentDto }> {
    return this.db.transaction(async (tx) => {
      const [found] = await tx
        .select({ orderId: payments.orderId })
        .from(payments)
        .where(eq(payments.id, paymentId));
      // Always the order first, then the payment: the same order as everywhere else.
      const [order] = await tx
        .select()
        .from(orders)
        .where(eq(orders.id, found!.orderId))
        .for('update');
      const [payment] = await tx
        .select()
        .from(payments)
        .where(eq(payments.id, paymentId))
        .for('update');
      const [refund] = await tx.select().from(refunds).where(eq(refunds.paymentId, paymentId));
      if (payment!.status === 'succeeded' || refund) {
        return { payment: toPaymentDto(payment!, refund) };
      }
      const update = async (change: Partial<typeof payments.$inferInsert>) => {
        const [row] = await tx
          .update(payments)
          .set({
            ...change,
            providerRef: answer.providerRef ?? payment!.providerRef,
            updatedAt: sql`now()`,
          })
          .where(eq(payments.id, paymentId))
          .returning();
        return row!;
      };
      const audit = (action: string, entry: { before?: unknown; after: unknown }) =>
        recordAudit(tx, { actor, action, entityType: 'order', entityId: order!.id, ...entry });

      if (answer.status === 'failed') {
        if (payment!.status === 'failed') return { payment: toPaymentDto(payment!) };
        const row = await update({ status: 'failed', failure: 'declined' });
        await audit('payment.failed', { after: toPaymentDto(row) });
        return { payment: toPaymentDto(row) };
      }

      const rightAmount =
        answer.amountMinor === payment!.amountMinor &&
        answer.currency.toUpperCase() === payment!.currency.toUpperCase();
      if (rightAmount && order!.status === 'pending_payment') {
        const row = await update({ status: 'succeeded', failure: null });
        await tx
          .update(orders)
          .set({ status: 'paid', version: sql`${orders.version} + 1`, updatedAt: sql`now()` })
          .where(eq(orders.id, order!.id));
        await audit('payment.succeeded', {
          before: { status: order!.status },
          after: { status: 'paid', payment: toPaymentDto(row) },
        });
        await enqueue(tx, 'order.paid', {
          orderId: order!.id,
          number: order!.number,
          paymentId: row.id,
        });
        return { payment: toPaymentDto(row) };
      }

      const reason: RefundReason = !rightAmount
        ? 'amount-mismatch'
        : order!.status === 'cancelled'
          ? 'order-cancelled'
          : 'paid-twice';
      const row = await update({
        status: 'failed',
        failure: rightAmount ? 'order-not-payable' : 'amount-mismatch',
      });
      return {
        payment: toPaymentDto(row, await this.requestRefund(tx, row, answer, reason, audit)),
      };
    });
  }

  private async requestRefund(
    tx: Tx,
    payment: PaymentRow,
    received: { amountMinor: number; currency: string },
    reason: RefundReason,
    audit: (action: string, entry: { after: unknown }) => Promise<void>,
  ): Promise<RefundRow | null> {
    if (received.amountMinor <= 0) return null;
    const [refund] = await tx
      .insert(refunds)
      .values({
        paymentId: payment.id,
        orderId: payment.orderId,
        amountMinor: received.amountMinor,
        currency: received.currency.toUpperCase(),
        reason,
      })
      .returning();
    await enqueue(tx, 'payment.refund-required', {
      orderId: payment.orderId,
      paymentId: payment.id,
      refundId: refund!.id,
      providerRef: payment.providerRef,
      amountMinor: refund!.amountMinor,
      currency: refund!.currency,
      reason,
    });
    await audit('payment.refund-required', { after: toPaymentDto(payment, refund) });
    return refund!;
  }

  /** Someone else's order answers exactly like a missing one. */
  private async readable(principal: Principal, orderId: string, who?: 'owner'): Promise<void> {
    const [order] = await this.db
      .select({ userId: orders.userId })
      .from(orders)
      .where(eq(orders.id, orderId));
    const allowed =
      order && (order.userId === principal.userId || (who !== 'owner' && isStaff(principal)));
    if (!allowed) throw notFound(`Order ${orderId} does not exist`);
  }
}
