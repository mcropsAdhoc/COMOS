# Runbook: reconciliation break

**Alerts:** `reconciliation_overdue`, `exceptions_money_or_records`.

Reconciliation compares a partner statement to our records to the smallest unit. A mismatch becomes an exception; nothing is auto-corrected.

1. Run reconciliation for the partner (console → Reconciliation, or `POST /v1/statements/reconcile`).
2. For each exception (`unknown_statement_line`, `amount_mismatch`, `missing_from_statement`):
   - Find the payment or transfer; get the partner's explanation in writing.
   - Close the exception only with a written decision naming who decided and why (see `exceptions.md`).
3. A statement line with no matching payment may be an unrelated partner activity or a fraud signal: involve compliance.
4. Reconcile again; the count must reach zero or every remainder must have a recorded decision.

Stablecoin-related exceptions (`stablecoin_stuck`, `paid_after_attempt_ended`, ...) are handled in `stablecoin.md`.
