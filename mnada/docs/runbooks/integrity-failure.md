# Runbook: integrity check failure

**Alert:** `integrity_check_failed` (critical), `integrity_check_overdue` (warning).

The hourly check verifies: balanced journals, balances equal sum of entries, append-only tables unmodified, audit hash chain intact, pool floors, one refund per payment, state machine validity, and (optionally) schema equals migrations.

1. Stop new payment creation if the failure involves the ledger or audit chain (admin switch / take API out of rotation). Do not "fix" rows.
2. Open the failed run (`GET /v1/ops/integrity`): the check name and offending ids are listed.
3. Escalate to the incident lead. Preserve evidence: take a backup now (`npm run backup`).
4. Find the cause via the audit log and database logs. A bug is corrected by a new compensating journal, never by editing history.
5. Re-run the check (`POST /v1/ops/integrity/run`); resume only when it passes and the incident lead agrees.
