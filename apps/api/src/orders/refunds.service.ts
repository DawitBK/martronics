import { Inject, Injectable, Logger } from '@nestjs/common';
import { conflict, notFound, toPage } from '@martronics/kit';
import { and, asc, count, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { recordAudit } from '../common/audit.js';
import type { Principal } from '../common/auth.js';
import { DB, type Database, type Tx } from '../db/db.module.js';
import { orders, payments, refunds, type RefundRow } from '../db/schema.js';
import { enqueue } from '../outbox/enqueue.js';
import type { ListRefundsQuery, RefundDto, ResolveRefund } from './orders.contract.js';
import { PAYMENT_PROVIDER, type PaymentProvider, type RefundResult } from './payment-provider.js';
import { PAYMENT_SYSTEM } from './payments.service.js';

/** While a provider may still be working on an answer, nobody can say by hand that a refund did not happen. */
const UNCLEAR_MINUTES = 10;

/** The provider's reference for a refund: the same until the provider itself ends the refund as not done. */
const referenceOf = (refund: RefundRow) => `${refund.id}-${refund.referenceSeq}`;

/**
 * Money that goes back to customers. A refund is requested by the payment that caused it, approved by
 * an administrator, and given to the provider once: the row is `processing`, and committed, before the
 * provider is called, so neither a second click nor a crash can start it a second time.
 */
@Injectable()
export class RefundsService {
  private readonly logger = new Logger('Refunds');

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
  ) {}

  async list(query: ListRefundsQuery) {
    const where = query.status ? eq(refunds.status, query.status) : undefined;
    const [rows, totals] = await Promise.all([
      this.db
        .select({ refund: refunds, number: orders.number })
        .from(refunds)
        .innerJoin(orders, eq(orders.id, refunds.orderId))
        .where(where)
        .orderBy(desc(refunds.createdAt), desc(refunds.id))
        .limit(query.limit)
        .offset(query.offset),
      this.db.select({ total: count() }).from(refunds).where(where),
    ]);
    return toPage(
      rows.map((r) => this.toDto(r.refund, r.number)),
      totals[0]?.total ?? 0,
      query,
    );
  }

  async approve(principal: Principal, id: string): Promise<RefundDto> {
    const { refund, payment } = await this.db.transaction(async (tx) => {
      const current = await this.lock(tx, id);
      if (current.status !== 'requested' && current.status !== 'failed') {
        throw conflict(
          'refund-not-approvable',
          'Refund cannot be approved',
          `A refund that is ${current.status} cannot be approved`,
        );
      }
      const [paid] = await tx.select().from(payments).where(eq(payments.id, current.paymentId));
      if (paid!.provider !== this.provider.name || !this.provider.refund) {
        throw conflict(
          'refund-by-hand',
          'This refund has to be made by hand',
          `The payment was taken through "${paid!.provider}", which cannot refund from here. Make the refund there, then record it here.`,
        );
      }
      const [row] = await tx
        .update(refunds)
        .set({
          status: 'processing',
          approvedBy: principal.userId,
          approvedAt: sql`now()`,
          providerRef: null,
          failure: null,
          updatedAt: sql`now()`,
        })
        .where(eq(refunds.id, id))
        .returning();
      await this.audit(tx, principal.userId, 'refund.approved', current, row!);
      return { refund: row!, payment: paid! };
    });

    try {
      const result = await this.provider.refund!({
        reference: referenceOf(refund),
        paymentReference: payment.id,
        providerRef: payment.providerRef,
        amountMinor: refund.amountMinor,
        currency: refund.currency,
        reason: refund.reason,
      });
      await this.record(id, result, principal.userId);
    } catch (error) {
      this.logger.error(`Refund ${id} has an unknown outcome: ${(error as Error).message}`);
      await this.db
        .update(refunds)
        .set({ failure: 'The provider gave no clear answer', updatedAt: sql`now()` })
        .where(and(eq(refunds.id, id), eq(refunds.status, 'processing')));
    }
    return this.get(id);
  }

  /**
   * What the provider cannot tell us, a person looked up: the refund was made (also when it was made by
   * hand on the provider's own site), or it was not and may be approved again.
   */
  async resolve(principal: Principal, id: string, input: ResolveRefund): Promise<RefundDto> {
    await this.db.transaction(async (tx) => {
      const current = await this.lock(tx, id);
      if (current.status === 'succeeded') {
        throw conflict('refund-done', 'This refund was already made');
      }
      if (current.status === 'processing') {
        if (current.providerRef && !input.refunded) {
          // The provider took it on and will say how it ended; giving it a second one now could pay twice.
          throw conflict(
            'refund-in-progress',
            'The provider is still working on this refund',
            'It accepted the refund and will report how it ends',
          );
        }
        const [age] = await tx
          .select({
            settling: sql<boolean>`${refunds.approvedAt} > now() - make_interval(mins => ${UNCLEAR_MINUTES})`,
          })
          .from(refunds)
          .where(eq(refunds.id, id));
        if (age!.settling) {
          throw conflict(
            'refund-in-progress',
            'The provider is still working on this refund',
            `Look again ${UNCLEAR_MINUTES} minutes after the approval`,
          );
        }
      } else if (!input.refunded) {
        throw conflict(
          'refund-not-in-progress',
          'This refund is not in progress',
          'Approve it to give it to the provider',
        );
      }
      const [row] = await tx
        .update(refunds)
        .set(
          input.refunded
            ? { status: 'succeeded', failure: null, completedAt: sql`now()`, updatedAt: sql`now()` }
            : { status: 'failed', failure: input.note, updatedAt: sql`now()` },
        )
        .where(eq(refunds.id, id))
        .returning();
      await this.audit(tx, principal.userId, 'refund.resolved', current, row!, input.note);
      if (input.refunded) await this.announce(tx, row!);
    });
    return this.get(id);
  }

  /** Ask the provider about the refunds it is working on. */
  async reconcile(paymentId?: string): Promise<number> {
    if (!this.provider.refundStatus) return 0;
    const due = this.db
      .select({ id: refunds.id })
      .from(refunds)
      .innerJoin(payments, eq(payments.id, refunds.paymentId))
      .where(
        and(
          eq(refunds.status, 'processing'),
          isNotNull(refunds.providerRef),
          eq(payments.provider, this.provider.name),
          paymentId
            ? eq(refunds.paymentId, paymentId)
            : sql`coalesce(${refunds.checkedAt}, ${refunds.approvedAt}) < now() - greatest(interval '2 minutes', (now() - ${refunds.approvedAt}) / 10)`,
        ),
      )
      .orderBy(asc(refunds.approvedAt))
      .limit(50);
    const rows = await this.db
      .update(refunds)
      .set({ checkedAt: sql`now()` })
      .where(inArray(refunds.id, due))
      .returning();
    for (const row of rows) {
      try {
        await this.record(
          row.id,
          await this.provider.refundStatus(row.providerRef!),
          PAYMENT_SYSTEM,
        );
      } catch (error) {
        this.logger.warn(`Refund ${row.id} could not be checked: ${(error as Error).message}`);
      }
    }
    return rows.length;
  }

  /** Write down the provider's answer. Only a refund in progress can change, so repeats do nothing. */
  private async record(id: string, result: RefundResult, actor: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const current = await this.lock(tx, id);
      if (current.status !== 'processing') return;
      if (result.status === 'pending') {
        await tx
          .update(refunds)
          .set({ providerRef: result.providerRef, failure: null, updatedAt: sql`now()` })
          .where(eq(refunds.id, id));
        return;
      }
      const [row] = await tx
        .update(refunds)
        .set(
          result.status === 'succeeded'
            ? {
                status: 'succeeded',
                providerRef: result.providerRef,
                failure: null,
                completedAt: sql`now()`,
                updatedAt: sql`now()`,
              }
            : {
                status: 'failed',
                failure: result.reason.slice(0, 500),
                // The provider had taken this refund on and ended it, so its reference is used up.
                ...(current.providerRef ? { referenceSeq: sql`${refunds.referenceSeq} + 1` } : {}),
                updatedAt: sql`now()`,
              },
        )
        .where(eq(refunds.id, id))
        .returning();
      await this.audit(tx, actor, `refund.${row!.status}`, current, row!);
      if (row!.status === 'succeeded') await this.announce(tx, row!);
    });
  }

  private announce(tx: Tx, refund: RefundRow): Promise<void> {
    return enqueue(tx, 'payment.refunded', {
      orderId: refund.orderId,
      paymentId: refund.paymentId,
      refundId: refund.id,
      amountMinor: refund.amountMinor,
      currency: refund.currency,
      reason: refund.reason,
    });
  }

  private audit(
    tx: Tx,
    actor: string,
    action: string,
    before: RefundRow,
    after: RefundRow,
    note?: string,
  ): Promise<void> {
    return recordAudit(tx, {
      actor,
      action,
      entityType: 'order',
      entityId: after.orderId,
      before: { refundId: before.id, status: before.status },
      after: {
        refundId: after.id,
        status: after.status,
        amountMinor: after.amountMinor,
        currency: after.currency,
        ...(note ? { note } : {}),
      },
    });
  }

  private async lock(tx: Tx, id: string): Promise<RefundRow> {
    const [row] = await tx.select().from(refunds).where(eq(refunds.id, id)).for('update');
    if (!row) throw notFound(`Refund ${id} does not exist`);
    return row;
  }

  private async get(id: string): Promise<RefundDto> {
    const [row] = await this.db
      .select({ refund: refunds, number: orders.number })
      .from(refunds)
      .innerJoin(orders, eq(orders.id, refunds.orderId))
      .where(eq(refunds.id, id));
    return this.toDto(row!.refund, row!.number);
  }

  private toDto(row: RefundRow, orderNumber: string): RefundDto {
    return {
      id: row.id,
      orderId: row.orderId,
      orderNumber,
      paymentId: row.paymentId,
      amountMinor: row.amountMinor,
      currency: row.currency,
      reason: row.reason,
      status: row.status,
      failure: row.failure,
      approvedAt: row.approvedAt?.toISOString() ?? null,
      completedAt: row.completedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
    };
  }
}
