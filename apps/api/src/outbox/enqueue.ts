import type { Tx } from '../db/db.module.js';
import { outboxEvents } from '../db/schema.js';

/** What happened to an order that the outside world should hear about. */
export type OutboxTopic =
  | 'order.placed'
  | 'order.paid'
  | 'order.cancelled'
  | 'order.fulfilled'
  | 'payment.refund-required'
  | 'payment.refunded';

/** Record an event. Call it with the transaction that makes the change, never outside it. */
export async function enqueue(
  tx: Tx,
  topic: OutboxTopic,
  payload: { orderId: string } & Record<string, unknown>,
): Promise<void> {
  await tx.insert(outboxEvents).values({ topic, payload });
}
