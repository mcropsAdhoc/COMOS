# Runbook: exceptions queue

**Alert:** `exceptions_unattended`.

An exception is something the system refused to guess about. Each has an owner role and a kind.

1. Console → Exceptions. Filter by kind; oldest first.
2. Take it (assign), investigate with the linked payment/transfer/statement, and close with a written decision (minimum length enforced). The decision is permanent and audited.
3. Exceptions that need money to move (refund, correction) use the normal payment or settlement paths, never a manual ledger edit.
4. Compliance exceptions (screening, hold) are closed only by compliance.

## `monitoring_review` (advisory flag)
A payment looked unusual for its business. It is **not held**. Open the payment, read the signals (each shows its numbers), and decide: nothing needed, ask the customer for context, or hold it through compliance with your own written reason. Close the exception with what you decided. A score is a prompt to look, never a finding.
