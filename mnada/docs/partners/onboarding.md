# Partner onboarding guide

**Honest status: no real partner adapter exists.** The interfaces (`PayoutAdapter`, `CollectionAdapter` in `packages/adapters`) and simulators are real; a real adapter requires the partner's API specification, sandbox and signed agreement, none of which are in this repo. We do not guess partner APIs (build-plan rule).

## Steps
1. **Legal first.** Agreement signed; licence and regulator approvals recorded (admin, two-person); written legal opinion on file for the corridor.
2. **Obtain** the API spec, sandbox credentials, webhook signing scheme, status-by-reference endpoint, statement format, rate limits, and support contacts.
3. **Check the must-haves** (a partner missing any of these cannot be integrated safely):
   - idempotent instruction by a client-supplied key
   - lookup of a payout by that key ("did you do this?")
   - signed webhooks with stable event ids
   - statements to the smallest unit, matching status amounts
4. **Write the adapter** implementing the interface; secrets via configuration, never in the repo.
5. **Run the conformance suite** against the partner's sandbox: implement a `ConformanceSubject` driver (see `apps/api/src/conformance.ts` and how `conformance.test.ts` drives the simulator). Every check must pass, including the two lost-response checks. A sandbox that cannot simulate a lost response cannot prove the most important behaviour; negotiate that or do not go live.
6. Record the result (`adapter_conformance` table via readiness evidence) and attach the partner agreement and legal opinion as evidence.
7. **Pilot** with tiny, pre-agreed amounts and the unknown-payout runbook rehearsed with that partner.
8. Go-live needs three distinct written sign-offs (readiness gate). This build can never report itself ready: live mode does not exist (R8).

## If the partner will also run the stablecoin leg
Everything above applies, plus: the partner must be a licensed provider in its country, list `stablecoin` and its tokens in its capabilities, answer `quote(token)`, and support `cancel(key)` with an honest answer: *cancelled* only when it will never execute. A provider that cannot say "too late" truthfully cannot be used, because the fallback to bank depends on that answer. See `docs/runbooks/stablecoin.md`. No real provider adapter exists yet. `runStablecoinConformance` covers `quote`, `cancel` (including that a paid transfer answers *too late*, never *cancelled*) and chain failure.

## If the partner will bid in the liquidity auction
It must also pass `runLiquidityConformance`: bids in the requested currency and valid into the future, answers `no_bid` instead of failing, and executes at exactly the debit it agreed. A sandbox that cannot simulate a declined bid, a held transfer or a chain failure fails those checks rather than skipping them.

## The adapter scaffold
`HttpPartnerAdapter` speaks the reference protocol in `wire-protocol.md`. For a real partner, change its request and response shapes to the partner's specification (keeping the rules at its top: signed, keyed writes never retried, unclear means unknown, exact amounts), run all three conformance suites against the partner's sandbox, then wire it into a registry in a reviewed change. No real partner is integrated.
