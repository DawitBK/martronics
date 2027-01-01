import { Inject, Injectable } from '@nestjs/common';
import { conflict, notFound, toPage } from '@martronics/kit';
import { count, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { recordAudit } from '../common/audit.js';
import type { Principal } from '../common/auth.js';
import { DB, type Database } from '../db/db.module.js';
import { orders, outboxEvents, type OutboxEventRow, type OutboxStatus } from '../db/schema.js';
import type { ListOutboxQuery, OutboxEventDto } from './outbox.contract.js';

/** The events that stopped and wait for a person. */
const ATTENTION: OutboxStatus[] = ['failed', 'uncertain'];

/** The order an event is about; null when its payload does not name one properly. */
const orderIdOf = (row: OutboxEventRow): string | null =>
  z.object({ orderId: z.uuid() }).safeParse(row.payload).data?.orderId ?? null;

const toDto = (row: OutboxEventRow, orderNumber: string | null): OutboxEventDto => ({
  id: row.id,
  topic: row.topic,
  orderId: orderIdOf(row),
  orderNumber,
  status: row.status,
  attempts: row.attempts,
  lastError: row.lastError,
  nextAttemptAt: row.nextAttemptAt.toISOString(),
  createdAt: row.createdAt.toISOString(),
  processedAt: row.processedAt?.toISOString() ?? null,
});

/** What an administrator can see and do about order events that did not reach a customer. */
@Injectable()
export class OutboxService {
  constructor(@Inject(DB) private readonly db: Database) {}

  async list(query: ListOutboxQuery) {
    const where =
      query.status === 'attention'
        ? inArray(outboxEvents.status, ATTENTION)
        : query.status
          ? eq(outboxEvents.status, query.status)
          : undefined;
    const [rows, totals] = await Promise.all([
      this.db
        .select()
        .from(outboxEvents)
        .where(where)
        .orderBy(desc(outboxEvents.id))
        .limit(query.limit)
        .offset(query.offset),
      this.db.select({ total: count() }).from(outboxEvents).where(where),
    ]);
    const ids = rows.map(orderIdOf).filter((id) => id !== null);
    const found = ids.length
      ? await this.db
          .select({ id: orders.id, number: orders.number })
          .from(orders)
          .where(inArray(orders.id, ids))
      : [];
    const numbers = new Map(found.map((o) => [o.id, o.number]));
    return toPage(
      rows.map((row) => toDto(row, numbers.get(orderIdOf(row) ?? '') ?? null)),
      totals[0]?.total ?? 0,
      query,
    );
  }

  /** Send a stopped event again. For an uncertain one this may be a second copy, which is why a person decides. */
  retry(principal: Principal, id: number): Promise<OutboxEventDto> {
    return this.settle(principal, id, 'outbox.retried', {
      status: 'pending',
      nextAttemptAt: sql`now()`,
      lockToken: null,
      handedOverAt: null,
    });
  }

  /** Close a stopped event without sending anything. */
  dismiss(principal: Principal, id: number): Promise<OutboxEventDto> {
    return this.settle(principal, id, 'outbox.dismissed', {
      status: 'dismissed',
      processedAt: sql`now()`,
      lockToken: null,
    });
  }

  private settle(
    principal: Principal,
    id: number,
    action: string,
    change: Parameters<ReturnType<Database['update']>['set']>[0],
  ): Promise<OutboxEventDto> {
    return this.db.transaction(async (tx) => {
      const [event] = await tx
        .select()
        .from(outboxEvents)
        .where(eq(outboxEvents.id, id))
        .for('update');
      if (!event) throw notFound(`Event ${id} does not exist`);
      if (!ATTENTION.includes(event.status)) {
        throw conflict(
          'outbox-event-not-stopped',
          'This event is not waiting for you',
          `An event that is ${event.status} needs no decision`,
        );
      }
      const [row] = await tx
        .update(outboxEvents)
        .set(change)
        .where(eq(outboxEvents.id, id))
        .returning();
      const orderId = orderIdOf(event);
      const [order] = orderId
        ? await tx.select({ number: orders.number }).from(orders).where(eq(orders.id, orderId))
        : [];
      await recordAudit(tx, {
        actor: principal.userId,
        action,
        entityType: 'outbox-event',
        entityId: String(id),
        before: { status: event.status, lastError: event.lastError },
        after: { status: row!.status },
      });
      return toDto(row!, order?.number ?? null);
    });
  }
}
