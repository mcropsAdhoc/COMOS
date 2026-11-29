# 0005 — M3 settlement design and departures

Date: 2026-11-29. Status: accepted.

**How a payment moves.** Humans act at three points only: the maker submits, an approver approves (a different person), and compliance
holds or releases. Everything else is a system step in `advance()` (`settlement.ts`), driven by outbox messages and a periodic `sweep()`.
Every external call follows one pattern: commit the intent and a deterministic idempotency key (`payout:<paymentId>`), make the call
outside any transaction, then record the result. A crash between commit and call is recovered by repeating the call with the same key.

**Departures from the plan**
1. **`status()` takes `{ idempotencyKey, externalRef? }`**, not just `externalRef` (plan §7). A timeout leaves us with no reference, and
   the idempotency key is the only thing that lets us ask "did you do it?". `Capabilities.statusByIdempotencyKey` records whether a
   partner supports that; a real adapter that cannot must not be used for payouts.
2. **"Funds received" is its own fact** (`payment.funds_received_at`, `received_amount`), separate from the FUNDED state, as decision 0003
   anticipated. FUNDED requires it in the full amount (R4, enforced by trigger). Wrong-amount funds are held (`ON_HOLD`) and refunded;
   late funds go `EXPIRED -> REFUND_PENDING`, a transition added to the plan's list. Funds are always recorded in the ledger as what
   actually arrived.
3. **A new quote clears the approval.** "A new quote and fresh approval" (plan §4) means the approver on the old quote does not carry over;
   the approver is cleared by (and only by) re-quoting, then set again with the next approval.
4. **A screening outage does not suspend a customer.** In M2 an `unknown` result auto-suspended a verified organisation. That was wrong:
   `unknown` now blocks payments (R5 needs "clear") but leaves KYB status alone; the sweep re-screens anything left `unknown`. Only a hit
   or a review suspends.
5. **`PAYOUT_UNKNOWN` is never retried blindly.** Not-found from the partner raises an ops exception. The only human resolution built is
   "declare failed, with written evidence" (audited, leads to refund). "Declare paid" needs statement matching (M4).
6. **Rounding:** fee rounds up, destination amount rounds down, both on integer minor units; rates are decimal strings converted to a
   minor-unit ratio (UGX 0 decimals, KES 2). Fee default 35 bps is configuration in `fee_schedule`, changed by two administrators.
7. **Defaults, not yet configuration:** quote lifetime 5 min, reservation lifetime 15 min, max FX rate age 60 s. They are parameters of
   `SettlementDeps` with these defaults; surfacing them in admin configuration comes with the operations console (M5).

**Ledger for one payment (UGX 1,000,000 -> KES, 35 bps).**
Funding: `pool UG +A` / `customer_funds -A`. Payout: `customer_funds +A`, `fee_income -F`, `fx_position UGX -N`, and in KES
`pool KE -B` / `fx_position KES +B`. Each set balances; the FX position accounts join the two currencies. After payout, the UG partner
holds A (of which F is fee) and the KE partner has paid B from its own pool: the difference is what M4's netting settles. A refund
returns `customer_funds` and the UG pool to where they started.

**Known gaps (listed, not hidden)**
- `RECONCILED` needs statement import and matching: M4. PAID is the end of M3.
- Partner simulators live in memory per process. In Docker Compose the API and worker therefore each have their own simulator state;
  the end-to-end run is exercised by the test suite. A standalone simulator service is a good M4/M6 task.
- No real partner adapter exists, and none may until a partner supplies specifications and sandbox access (R8).
- Two-person control still missing for partner bank details and manual ledger entries (neither exists yet).
- A payment rejected after funds arrive in a terminal state (e.g. funds landing on a REJECTED payment) is recorded in the ledger and
  raises `unexpected_funds` for a human; there is no automated refund for it.
- Pool funding is simulated as partner-owned (plan §13 default); who funds pools in reality is an open founder decision.
