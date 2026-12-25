-- Money that already had to go back when refunds were only written to the outbox: each such event becomes a refund
-- that waits for an administrator, so none is forgotten. Nothing is refunded by this migration.
INSERT INTO refunds (payment_id, order_id, amount_minor, currency, reason, created_at)
SELECT DISTINCT ON (p.id) p.id, p.order_id, p.amount_minor, p.currency, 'order-cancelled', e.created_at
FROM outbox_events e
JOIN payments p ON p.id::text = e.payload ->> 'paymentId'
WHERE e.topic = 'payment.refund-required' AND p.amount_minor > 0
ORDER BY p.id, e.id
ON CONFLICT (payment_id) DO NOTHING;
--> statement-breakpoint
UPDATE payments SET failure = 'order-not-payable'
FROM refunds
WHERE refunds.payment_id = payments.id AND payments.failure IS NULL;
