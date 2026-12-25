-- The cut-off for order e-mails. Events recorded before this migration were never sent, because nothing read them.
-- They are closed here, with the reason, so that the first start of the dispatcher does not e-mail customers about
-- orders from long ago. The rows stay as they are otherwise: nothing is deleted.
UPDATE outbox_events
SET status = 'skipped',
    processed_at = now(),
    last_error = 'Recorded before order e-mails existed'
WHERE processed_at IS NULL;
