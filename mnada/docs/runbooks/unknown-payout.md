# Runbook: unknown payout (PAYOUT_UNKNOWN)

**Alert:** `payout_unknown`. **Rehearsed:** see `rehearsals/2026-11-29-unknown-payout.md` (re-run with `npm run rehearse`).

## What it means
We asked a partner to pay out, and the answer never came back (timeout, dropped connection). The partner may or may not have paid. **We do not know. Never treat it as failed, and never send the instruction again by hand.**

## What the system does by itself
1. Asks the partner "did you do this?" using our idempotency key (`status()`), repeatedly.
2. Partner says succeeded → the payment moves forward and the ledger records it.
3. Partner says it never saw it (`not_found`) for long enough → the system may retry using the SAME key, so a late arrival cannot pay twice.
4. If it stays unknown past the threshold, the alert opens.

## What you do
1. Open the payment in the console. Read the timeline and the partner reference, if any.
2. **Ask the partner in writing**, quoting our idempotency key and amount. Get their answer as evidence (email, portal screenshot, statement line).
3. Decide:
   - **Partner paid, amounts match:** do nothing to the ledger by hand; run reconciliation for the partner so the statement line matches (`reconciliation-break.md` if not).
   - **Partner never received it:** declare the payout failed (operations role, evidence of 10+ characters naming the partner's confirmation). The system re-asks the partner first and **refuses (409)** if the partner reports paid or pending, or if the amount differs. The customer is then refunded exactly once.
   - **The amount differs** (partner paid a different amount): do NOT declare failed and do NOT refund. Nothing is posted to the ledger. Operations and compliance agree the correction with the partner in writing (they refund the difference, or we record the difference as an exception with a written decision). Open an exception of kind `payout_amount_mismatch` and close it only with the partner's written confirmation.
4. Confirm the alert resolved and that the integrity check passes (`integrity-failure.md` if not).

## Never
- Re-instruct the payout manually at the partner.
- Declare failed on a hunch, or because the customer is waiting.
- Edit ledger rows (they are append-only; the database refuses).
