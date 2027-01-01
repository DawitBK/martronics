import { randomUUID } from 'node:crypto';
import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { and, asc, eq, inArray, isNotNull, isNull, lt, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import { DB, type Database } from '../db/db.module.js';
import {
  orderItems,
  orders,
  outboxEvents,
  REFUND_REASONS,
  users,
  type OutboxEventRow,
} from '../db/schema.js';
import { MAILER, MailRefusedError, type Mailer, type MailMessage } from './mailer.js';
import { orderEmail } from './messages.js';

export const OUTBOX_OPTIONS = 'MARTRONICS_OUTBOX_OPTIONS';

export interface OutboxOptions {
  /** How often the background loop looks for events; 0 turns it off (tests call `drain`). */
  pollMs: number;
  /** An event that waited longer than this before its first try is skipped. */
  maxAgeHours: number;
  /** The storefront's public address for the links, or undefined for e-mails without links. */
  webUrl?: string | undefined;
}

const MAX_ATTEMPTS = 7;
/** Longer than any single e-mail can take (the mailer's own timeouts are far below it). */
const LEASE_SECONDS = 300;
/** 30 s, 2 min, 8 min, 32 min, 2 h, 6 h. */
const pauseSeconds = (attempts: number) => Math.min(30 * 4 ** (attempts - 1), 6 * 3600);

const refundFactsSchema = z.object({
  amountMinor: z.number().int(),
  currency: z.string(),
  reason: z.enum(REFUND_REASONS),
});

type Prepared = { mail: MailMessage } | { skip: string };

/**
 * Sends the outbox to customers. One event is one e-mail, also with several API processes and when a
 * process dies halfway (ADR 0007):
 *
 * 1. claim one event with `FOR UPDATE SKIP LOCKED` and commit, under a fresh token and a time limit;
 * 2. write the e-mail;
 * 3. commit "handed over", and only then give it to the mail server;
 * 4. commit the result.
 *
 * A process that dies before step 3 has sent nothing, so the event is simply tried again. One that
 * dies between 3 and 4 may have sent it: nobody can know, so the event becomes `uncertain` and an
 * administrator decides. A certain refusal is tried again with growing pauses, then kept as `failed`.
 */
@Injectable()
export class OutboxDispatcher implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Outbox');
  private timer: NodeJS.Timeout | undefined;
  private pass: Promise<number> | undefined;
  private stopping = false;

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(OUTBOX_OPTIONS) private readonly options: OutboxOptions,
    @Inject(MAILER) private readonly mailer: Mailer,
  ) {}

  onModuleInit(): void {
    if (!this.mailer.configured) {
      this.logger.warn(
        'No mail server is configured (SMTP_URL): order e-mails are recorded as skipped',
      );
    }
    if (this.options.pollMs <= 0) return;
    this.timer = setInterval(() => {
      this.pass ??= this.drain()
        .catch((error: unknown) => {
          this.logger.error(`The outbox could not be read: ${(error as Error).message}`);
          return 0;
        })
        .finally(() => {
          this.pass = undefined;
        });
    }, this.options.pollMs);
    this.timer.unref();
  }

  /** Lets the e-mail in hand finish, so a normal restart never leaves an uncertain one behind. */
  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    await this.pass;
  }

  /** Handle every event that is due, one at a time. Returns how many were handled. */
  async drain(): Promise<number> {
    await this.releaseExpired();
    let handled = 0;
    while (!this.stopping) {
      const event = await this.claim();
      if (!event) break;
      await this.handle(event);
      handled += 1;
    }
    return handled;
  }

  /** Events whose dispatcher disappeared: safe to try again only when nothing was handed over. */
  private async releaseExpired(): Promise<void> {
    const expired = and(
      eq(outboxEvents.status, 'sending'),
      lt(outboxEvents.lockedUntil, sql`now()`),
    );
    await this.db
      .update(outboxEvents)
      .set({
        status: sql`case when ${outboxEvents.attempts} >= ${MAX_ATTEMPTS} then 'failed' else 'pending' end`,
        nextAttemptAt: sql`now()`,
        lockedUntil: null,
        lastError: 'The dispatcher stopped before the e-mail was handed over',
      })
      .where(and(expired, isNull(outboxEvents.handedOverAt)));
    const uncertain = await this.db
      .update(outboxEvents)
      .set({
        status: 'uncertain',
        lockedUntil: null,
        lastError: 'The dispatcher stopped while sending: the e-mail may or may not have gone out',
      })
      .where(and(expired, isNotNull(outboxEvents.handedOverAt)))
      .returning({ id: outboxEvents.id });
    for (const { id } of uncertain) {
      this.logger.error(`Event ${id} is uncertain and waits for an administrator`);
    }
  }

  private async claim(): Promise<OutboxEventRow | undefined> {
    const due = this.db
      .select({ id: outboxEvents.id })
      .from(outboxEvents)
      .where(
        and(
          isNull(outboxEvents.processedAt),
          eq(outboxEvents.status, 'pending'),
          lte(outboxEvents.nextAttemptAt, sql`now()`),
        ),
      )
      .orderBy(asc(outboxEvents.id))
      .limit(1)
      .for('update', { skipLocked: true });
    const [event] = await this.db
      .update(outboxEvents)
      .set({
        status: 'sending',
        attempts: sql`${outboxEvents.attempts} + 1`,
        lockToken: randomUUID(),
        lockedUntil: sql`now() + make_interval(secs => ${LEASE_SECONDS})`,
        handedOverAt: null,
      })
      .where(eq(outboxEvents.id, sql`(${due})`))
      .returning();
    return event;
  }

  private async handle(event: OutboxEventRow): Promise<void> {
    let prepared: Prepared;
    try {
      prepared = await this.prepare(event);
    } catch (error) {
      return this.refused(event, error as Error);
    }
    if ('skip' in prepared) {
      await this.db
        .update(outboxEvents)
        .set({
          status: 'skipped',
          processedAt: sql`now()`,
          lockedUntil: null,
          lastError: prepared.skip,
        })
        .where(this.stillMine(event));
      return;
    }

    const handedOver = await this.db
      .update(outboxEvents)
      .set({ handedOverAt: sql`now()` })
      .where(and(this.stillMine(event), sql`${outboxEvents.lockedUntil} > now()`))
      .returning({ id: outboxEvents.id });
    // Too slow: the claim ran out and the event belongs to someone else now.
    if (handedOver.length === 0) return;

    try {
      await this.mailer.send(prepared.mail);
    } catch (error) {
      if (error instanceof MailRefusedError) return this.refused(event, error);
      this.logger.error(`Event ${event.id} is uncertain and waits for an administrator`);
      await this.db
        .update(outboxEvents)
        .set({
          status: 'uncertain',
          lockedUntil: null,
          lastError: `The e-mail may or may not have gone out: ${(error as Error).message}`.slice(
            0,
            500,
          ),
        })
        .where(this.stillMine(event));
      return;
    }
    await this.db
      .update(outboxEvents)
      .set({ status: 'sent', processedAt: sql`now()`, lockedUntil: null, lastError: null })
      .where(
        // Also when the claim ran out meanwhile: the answer is known after all.
        and(
          eq(outboxEvents.id, event.id),
          eq(outboxEvents.lockToken, event.lockToken!),
          inArray(outboxEvents.status, ['sending', 'uncertain']),
        ),
      );
  }

  /** Nothing went out, for certain: try again after a pause, or give up and keep the reason. */
  private async refused(event: OutboxEventRow, error: Error): Promise<void> {
    const reason = error.message.slice(0, 500);
    const last = event.attempts >= MAX_ATTEMPTS;
    this.logger.warn(
      `Event ${event.id} (${event.topic}) failed, try ${event.attempts}${last ? ', giving up' : ''}`,
    );
    await this.db
      .update(outboxEvents)
      .set({
        status: last ? 'failed' : 'pending',
        nextAttemptAt: sql`now() + make_interval(secs => ${pauseSeconds(event.attempts)})`,
        lockedUntil: null,
        handedOverAt: null,
        lastError: reason,
      })
      .where(this.stillMine(event));
  }

  private stillMine(event: OutboxEventRow) {
    return and(
      eq(outboxEvents.id, event.id),
      eq(outboxEvents.lockToken, event.lockToken!),
      eq(outboxEvents.status, 'sending'),
    );
  }

  private async prepare(event: OutboxEventRow): Promise<Prepared> {
    if (!this.mailer.configured) return { skip: 'No mail server was configured' };
    // Only before the first try: an event already being tried, or sent again by an administrator, goes on.
    const ageHours = (Date.now() - event.createdAt.getTime()) / 3_600_000;
    if (event.attempts === 1 && ageHours > this.options.maxAgeHours) {
      return { skip: `Older than ${this.options.maxAgeHours} hours before its first try` };
    }
    const { orderId } = event.payload as { orderId?: string };
    const [order] = await this.db
      .select({
        id: orders.id,
        number: orders.number,
        totalMinor: orders.totalMinor,
        currency: orders.currency,
        email: users.email,
        firstName: users.firstName,
        closed: isNotNull(users.deletedAt),
      })
      .from(orders)
      .innerJoin(users, eq(users.id, orders.userId))
      .where(eq(orders.id, orderId ?? ''));
    if (!order) throw new Error(`Order ${orderId} does not exist`);
    if (order.closed) return { skip: 'The customer closed their account' };
    const items = await this.db
      .select()
      .from(orderItems)
      .where(eq(orderItems.orderId, order.id))
      .orderBy(asc(orderItems.id));
    const refund = refundFactsSchema.safeParse(event.payload).data;
    const link = this.options.webUrl ? `${this.options.webUrl}/orders/${order.id}` : null;
    const draft = orderEmail(event.topic, { ...order, items, link }, refund);
    if (!draft) return { skip: 'This event has no e-mail' };
    return {
      mail: {
        ...draft,
        to: order.email,
        messageId: `<order-event-${event.id}@${this.mailDomain()}>`,
      },
    };
  }

  private mailDomain(): string {
    return this.options.webUrl ? new URL(this.options.webUrl).hostname : 'martronics.invalid';
  }
}
