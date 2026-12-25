# ADR-0007: One order event sends one e-mail

**Status:** accepted

Every step of an order (placed, paid, cancelled, fulfilled) is written to `outbox_events` in the
transaction that makes the change. A dispatcher inside the API process now reads that table and
e-mails the customer.

## Once, and never silently not at all

A mail server and a database cannot commit together, so one moment stays open: a process that dies
after handing over an e-mail and before recording the answer cannot know whether it went out. The
dispatcher keeps that moment as small as one conversation with the mail server, and never guesses.

1. One event is claimed with `FOR UPDATE SKIP LOCKED`, under a fresh token and a five-minute limit,
   and the claim is committed. Two API processes never hold the same event.
2. The e-mail is written.
3. "Handed over" is committed, and only then does the mail server get the e-mail.
4. The result is committed.

A process that dies before step 3 has sent nothing, so the event is tried again when the claim runs
out. One that dies between 3 and 4 leaves an event that may have been sent: it becomes `uncertain`,
is **not** sent again by itself, and waits for an administrator under Admin, E-mails. A normal
restart lets the e-mail in hand finish first.

The alternative, trying again after any crash, is simpler and sends some customers the same e-mail
twice. We prefer a rare question to an administrator.

## Knowing whether a failure is certain

`SmtpMailer` drives Nodemailer's SMTP connection itself instead of its ready-made transport, because that
one reports a broken connection in the same way before and after the message was handed over. Until the
message is offered, every failure is certain. After that only a refusal by the server is; silence or a
broken connection is not. An e-mail may take two minutes at most, well inside the five-minute claim. A
password is only sent over an encrypted connection, except to a server on the same machine.

Nodemailer is the one new runtime dependency: SMTP with its encryption, sign-in and message encoding is
not something to write here.

## Failures

A certain refusal (the server said no, or could not be reached) is tried seven times, with pauses of
30 seconds, 2, 8 and 32 minutes, 2 hours and 6 hours. After the last try the event is `failed` and its
reason is kept. Administrators can send a failed or uncertain event again, or close it; both are in the
audit log.

## The cut-off

Events recorded before this change were never sent. Migration `0004_outbox_cutoff` closes all of
them as `skipped`, so the first start does not e-mail customers about old orders. The same idea
covers later gaps: an event that waited more than `OUTBOX_MAX_AGE_HOURS` (72) before its first try
is skipped. Without mail settings events are recorded as skipped too, so configuring mail later does
not send a backlog.
