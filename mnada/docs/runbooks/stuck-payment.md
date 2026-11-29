# Runbook: stuck payment

**Alert:** `payments_stuck`. A payment has sat in a non-final state longer than its threshold.

1. Open the payment; read its state and the last audit events.
2. By state:
   - `AWAITING_FUNDS`: customer has not paid. Contact them; it expires by policy.
   - `FUNDS_RECEIVED` / `SCREENING`: check screening provider status and the organisation's verification.
   - `ON_HOLD`: compliance owns it. Check the hold reason; do not release without their written decision.
   - `PAYOUT_INSTRUCTED`: the partner has it; check the partner status page and `partner-outage.md`.
   - `PAYOUT_UNKNOWN`: go to `unknown-payout.md`.
3. The sweep drives automatic steps; if nothing moves, check the worker and `outbox.md`.
4. Never force a state in the database. Transitions are guarded by a trigger and every one writes an audit event.
