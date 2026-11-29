# Runbook: exceptions queue

**Alert:** `exceptions_unattended`.

An exception is something the system refused to guess about. Each has an owner role and a kind.

1. Console → Exceptions. Filter by kind; oldest first.
2. Take it (assign), investigate with the linked payment/transfer/statement, and close with a written decision (minimum length enforced). The decision is permanent and audited.
3. Exceptions that need money to move (refund, correction) use the normal payment or settlement paths, never a manual ledger edit.
4. Compliance exceptions (screening, hold) are closed only by compliance.
