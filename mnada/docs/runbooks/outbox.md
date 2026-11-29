# Runbook: outbox backlog or dead messages

**Alerts:** `outbox_backlog`, `outbox_dead_letters`.

The outbox holds work the system has promised to do (call a partner, send a notification). The worker claims messages and processes them.

## Backlog (old pending messages)
1. Is the worker running? Check `mnada_outbox_*` metrics and the worker logs. Restart it if not; claims are safe to repeat (SKIP LOCKED, idempotent handlers).
2. Is a partner down? Messages for that partner will retry with backoff; see `partner-outage.md`.
3. Increase `WORKER_CONCURRENCY` only if the database is healthy (watch `mnada_db_transaction_retries_total`).

## Dead messages (retries exhausted)
1. Read the last error on the message. Fix the cause (credentials, partner contract, bug).
2. Re-queue through the supported admin path; the handler is idempotent. Do not delete rows.
3. If the message relates to a payout, check `unknown-payout.md` first: the payout may already have been done.
