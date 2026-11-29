# 0003 — M1 departures and choices

Date: 2026-11-29. Status: accepted.

1. **Two transitions added to the plan's list.** `EXPIRED -> QUOTED` (plan §4: an expired quote "needs a new quote and
   fresh approval"; it re-enters at QUOTED and must pass QUOTED -> APPROVED again) and `ON_HOLD -> REFUND_PENDING`
   (sanctions match after funding, scenario 5, must return client money, not strand it). `ON_HOLD` may be entered from
   any pre-instruction state and returns only to where it began; a hold on funded money may not go to REJECTED.
   *Not yet modelled:* funds that arrive after a quote has expired (scenario 2). That needs a "funds received" fact
   separate from the FUNDED state and is left to M3.
2. **Invariants live in the database too.** Balanced journals (deferred, at commit), append-only entries, matching
   entry/account currency, the pool floor, legal payment transitions, and R4 are triggers/constraints. The TypeScript layer
   validates first for clear errors. Consequence: ledger writes must be inside a transaction; a bare autocommit post fails.
3. **Sign convention.** Entry amounts are signed: positive = debit, negative = credit. A pool's position at a partner is a
   debit (positive) balance.
4. **Stored balances** are maintained by a trigger and compared to a rebuild from entries by `balanceMismatches`.
   Application database roles with no write access to `ledger_balance` come with M6 hardening.
5. **Worker runs from the API package** (`npm run worker -w @mnada/api`) until there is a measured reason to split
   `apps/worker` (plan §2). Outbox delivery is at-least-once with a dedupe key; handlers must be idempotent.
6. **Payments carry `organisation_ref` as text** until the organisation tables arrive in M2.
