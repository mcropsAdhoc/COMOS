# 0006 — M4 netting, residuals and reconciliation

Date: 2026-11-29. Status: accepted.

## How netting works here

A partner pair is ordered (A, B) by adapter key; **A's currency is the reference currency**. Every PAID payment between them is
valued at the rates *locked on that payment* (already in its stored source and destination amounts), so no rate is applied at
netting time:

| | a payment collected by A, paid by B | a payment collected by B, paid by A |
|---|---|---|
| counts towards | `grossAtoB` = sum of net source amount (A's currency) | `grossBtoA` = sum of destination amount (A's currency) |

`offset = min(grossAtoB, grossBtoA)`, `residual = |grossAtoB - grossBtoA|`, `offsetBps = offset / larger`. The same payments leave a
**net position in each currency** on the FX position accounts; the position equals the gross difference exactly (property-tested).
Netting runs *after* payout: it never delays a payment. A payment is netted at most once, ever (`netting_item.payment_id` is unique).

**Closing the batch.** Positive position = that partner is short. The creditor receives exactly its own position in its currency;
the debtor is debited whatever its partner actually converted at. Per currency the entries sum to zero:

```
creditor:  pool +R         fx_position -P_c        fx_difference +(P_c - R)     (R = P_c, so 0)
debtor:    pool -D         fx_position -P_d        fx_difference +(P_d + D)     (P_d < 0; the gap is the FX difference)
```

After a batch settles, **each partner's pool has moved by exactly the fees it collected, plus any tracked FX difference, and nothing
else**. The tests assert this to the minor unit at 0%, 45% and 100% offset (fixture: 1 UGX = 0.1 KES; UGX 10,000,000 against
KES 450,000.00 gives offset 44,842,500 of 99,650,000 = exactly 45%).

## Residual transfer
- **Route**: every rail with a cost row is evaluated by the same policy engine, with `purpose: 'rebalancing'` (R2 and R3 apply in full;
  per-payment size limits and risk tier do not). Of the allowed rails that the sending partner supports, the cheapest wins. On seed data
  that is `bank`; stablecoin is never allowed, however cheap. Policy is evaluated again immediately before instructing.
- **Currency moves (scenario 8)**: at netting an estimate of the debit is stored. Before instructing, it is recomputed; a move beyond
  the tolerance (default 100 bps) parks the transfer for review and raises `fx_moved`. Operations accept the new estimate in writing
  (audited) and it proceeds. The actual debit is whatever the partner reports; the difference is booked in `fx_difference:<ccy>`.
- **Unknown outcome**: same discipline as payouts. Timeout means unknown; the answer comes from `status()` by idempotency key. Never re-sent.
- **Partner settlement accounts** are two-person (entered by one administrator, confirmed by another), encrypted, and never used unconfirmed.
- If the money has moved but the ledger cannot record it (the debtor pool cannot absorb the debit), the fact is kept as an exception
  (`residual_posting_blocked` / `residual_posting_failed`) and the batch stays open. Nothing is lost silently.

## Reconciliation
`reconcileStatements` (daily in the worker) imports a partner statement (idempotent by `(adapter, external_ref)`; lines are immutable),
then matches every line to a transfer we know, comparing direction, currency and amount to the minor unit:
`unknown_statement_line` (scenario 9), `statement_amount_mismatch`, `statement_ahead_of_ledger`, `missing_from_statement`, and
`position_break` (the ledger's movement on the pool against the statement's net movement, per currency; opening seed balances excluded).
A payment becomes `RECONCILED` only when both its collection and its payout matched. Exceptions are deduplicated, listed with cursor
pagination, and closed only by a person with a written reason.

## Departures and additions
1. **Per-currency payment limits** (`membership_limit`). M2's single-currency limit could not express a user who approves in UGX and KES.
2. **Least-privilege database roles.** Tenant code runs as `mnada_app` with an explicit short list of grants (no ledger, queue,
   netting, statements, webhooks, partner accounts, fees, screening); staff as `mnada_staff` with broader grants and explicit RLS
   policies. This fixes a gap in M2/M3, where the tenant role could read the ledger, the exception queue and other tenants'
   idempotency records. `idempotency_record` and `reservation` are now tenant-scoped; approvals expose no evidence file to tenants.
   **Known limit:** one login that is a member of both roles can `SET ROLE` between them, so this protects against application bugs and
   a flipped scope setting, not against arbitrary SQL. Production needs separate logins and pools for tenant and staff work (M6 checklist).
3. `PolicyInput.purpose` (`payment` | `rebalancing`), and `PayoutRequest.purpose/debitCurrency`, `AdapterStatus.debited` for residuals.
4. `payment.paid_at` (netting windows use it).
5. New endpoints: `/v1/ops/exceptions` (+ resolve), `/v1/ops/netting-runs`, `/v1/ops/reconciliations`, `/v1/statements`,
   `/v1/admin/partner-accounts`, `/v1/admin/fees` (the last two with confirm steps). The plan's `GET /v1/statements` returns JSON here;
   CSV export is M5.

## Known gaps
- One currency pair per partner pair (a pair mixing currencies is refused). Multi-currency partners need per-currency pair keys.
- PAPSS and stablecoin rails have cost rows but no adapter: they can never be chosen until an adapter exists (stablecoin: M7, on a testnet first).
- Partner statement conventions are the simulator's (a residual's receiving line is `<ref>:credit`). A real adapter must map its own.
- Reconciliation matches by external reference. Partners that do not echo our reference need a second matching key (amount, date, counterparty).
- No "declare paid" for an unknown payout and no automated resolution for any reconciliation exception: humans decide, with a reason.
- A standalone simulator service (so Docker Compose can run a full flow) is still outstanding.
