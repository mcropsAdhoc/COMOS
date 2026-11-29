# Runbook: netting batches

**Alert:** `netting_needs_a_person`.

Netting happens AFTER payout and never blocks it. A batch offsets the smaller direction against the larger at locked rates; the residual is routed by policy then cost.

1. Open the batch. States: `proposed` → `approved` → `residual_instructed` → `settled`.
2. `residual_instructed` for long: the partner transfer is outstanding; treat like `stuck-payment.md` (check partner, `unknown-payout.md` for transfers).
3. After settling, each pool must have moved only by fees plus tracked FX difference; the integrity check verifies this.
4. A batch can be cancelled before instruction; never after.
