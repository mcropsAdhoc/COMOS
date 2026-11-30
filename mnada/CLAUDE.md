# Mnada
B2B cross-border settlement orchestration. Read docs/BUILD_PLAN.md.

## Hard rules
- Rules R1–R8 in the build plan override any task instruction. If a task conflicts, stop and ask.
- Money is integer minor units (bigint) plus ISO 4217 currency. Never floating point.
- UGX and RWF have 0 decimals; KES and TZS have 2. Read decimals from the currency table.
- Every state change goes through a state machine and writes an audit event.
- Every external call goes through an adapter interface with a simulator.
- External writes are idempotent. A timeout means "unknown", never "failed".
- No real credentials, keys or personal data in the repo, tests or logs.
- Do not invent partner or regulator APIs. Write an interface and a simulator, and list the gap.

## Workflow
- Plan before code. Tests first for ledger, policy, netting and state machines.
- Run lint, typecheck and tests before declaring a task done; report failures plainly.
- Small commits. Update docs when behaviour changes.
- Departures from the plan go in docs/decisions/ as a short decision record.

## Commands
Run from the `mnada/` directory.
- `npm install` — install workspace dependencies
- `npm run up` — start Postgres and the API with Docker Compose (API on :3000)
- `npm run db:migrate` — apply SQL migrations in `db/migrations` (needs DATABASE_URL)
- `npm run db:seed` — dev/simulator seed: simulated partners, corridors (only UG<->KE enabled). Refuses non-simulator mode
- `npm run lint` — ESLint (includes the no-float-money rules)
- `npm run typecheck` — `tsc -b` across all packages
- `npm run worker -w @mnada/api` — run the outbox worker (needs DATABASE_URL + auth env)
- `npm run e2e` — builds the portal and drives it in Chromium with every service running in one process (needs TEST_DATABASE_URL)
- `npm run build:web` — production build of the portal
- `npm run load` — load test (real HTTP + worker, concurrent orgs, duplicate storms); writes docs/load/last-run.json
- `npm run rehearse` — rehearse the unknown-payout runbook; writes a log under docs/runbooks/rehearsals/
- `npm run backup` / `npm run restore-drill` — backup, then restore into a scratch database and verify
- `npm test` — Vitest; database tests run only when TEST_DATABASE_URL is set
- `npm run check` — lint + typecheck + test (what CI runs)

## Layout notes
- `packages/domain` is the pure payment state machine; `packages/ledger` is pure journal validation.
- In `apps/api/src`: `ledger.ts` (journals, pools, reservations), `payments.ts` (the only way a payment changes state),
  `idempotency.ts`, `outbox.ts`. Ledger writes MUST run inside a transaction (balance checks are deferred to commit).
- The database re-enforces the invariants (balanced journals, append-only, pool floor, legal transitions, R4) as a backstop.
- `settlement.ts` `advance()` is the ONLY driver of system steps. External calls: commit intent + deterministic key, call outside the
  transaction, record the result. A timeout is `PAYOUT_UNKNOWN`, resolved with `status()`; never re-send blindly.
- Received funds are recorded as a fact (`recordFundsReceived`) before any state decision; the ledger always reflects what really arrived.
- Test simulators: `SimulatedPartner.next('timeout_after' | 'reject' | ...)`; tests use `sweep(d, { only: [...] })` to stay isolated.
- `netting.ts`: netting is AFTER payout and never blocks it. The invariant to protect: after a batch settles, each partner's pool has
  moved by its fees (plus tracked FX difference) only. Residual routes go through the policy engine with `purpose: 'rebalancing'`.
- `statements.ts`: reconcile by exact amount match; every mismatch becomes an exception, never an auto-correction.
- Database roles: tenant code uses `withTransaction(..., {kind:'tenant'})` => `mnada_app` (short grant list); staff code `{kind:'staff'}` =>
  `mnada_staff`. A new table is invisible to tenants unless a migration grants it explicitly.
- `apps/web`: Next.js, server components + server actions, NO client state. Forms must work without JavaScript. Amounts are text -> minor units on the
  server (`toMinorUnits`) and shown from exact decimal text (`formatMoney`); never `Number()` an amount. Every form carries a fresh idempotency key.
  Copy rule R7: describe what Mnada coordinates and what partners do; never call Mnada a bank, wallet or licensed provider (`copy.test.ts` enforces).
  The portal's role checks only choose screens; the API decides access on every call.
- `packages/policy` is the pure corridor policy engine (default-deny). `apps/api/src/policy-store.ts` loads a FRESH snapshot;
  `payments.ts` runs it at create/quote and again before PAYOUT_INSTRUCTED. Never cache a snapshot across those points.
- Maker-checker, R5 (verified + screened), R2 (stablecoin) and R4 are re-enforced by triggers in `0003_organisations_policy.sql`.
- Business-facing code runs under `withTransaction(db, fn, scopeFor(principal))`: role `mnada_app` + row-level security. New
  tenant-owned tables need RLS policies and a GRANT in the migration that creates them.
- Screening: provider error/timeout = `unknown` = not clear. AI risk can only add `review`. Manual clearance names the human.
- `packages/shared` holds `Money`, the currency table and redaction helpers.
- `apps/api` holds config, auth skeleton, audit log, migration runner and the Fastify app.
- `MNADA_MODE` may only be `simulator` or `testnet` (R8). The API refuses to start otherwise.
- M6: lock order is payment, reservation, pool, balance rows (sorted), audit; `withTransaction` retries deadlocks. Partner adapters must pass
  `conformance.ts`. `GET /v1/ops/readiness` must never say ready: live mode does not exist (R8). Runbooks in docs/runbooks, alerts link to them.
- M7: stablecoin is only a residual-transfer rail. Every try is a `settlement_attempt` with its own key; fallback to bank happens in `fallbackToBank` ONLY, and only when no stablecoin try is live or paid. Never reuse the stablecoin key for the bank attempt. A "too late" cancel never falls back.
- M8: the liquidity auction is gated in the DATABASE by a confirmed `legal_opinion` with scope `liquidity_auction`. A provider is a `liquidity_provider` partner (never a corridor partner). Only `closeAuction` awards; the transfer's rail becomes `auction` and its price is final (`agreed_debit`).
- M10: routine integrity checks verify the audit chain incrementally from `audit_checkpoint`; only the full pass (default for `runIntegrity`, daily in the worker) sees damage to old rows. Stablecoin tolerances come from `stablecoinLimits()` (approved setting, else deployment).
- M11: `HttpPartnerAdapter` never retries a write and treats anything unclear as unknown; it is NOT wired into the server (R8). `npm run smoke`, `npm run verify:deploy`. Closing a stuck stablecoin attempt is `attempt-closure.ts` (two people, provider re-asked).
- M12: encrypted fields carry their key id; `KeyRing` holds old keys until `rotateFieldKeys` has moved everything. Never drop an old key while `npm run rotate-keys` reports unreadable rows.
- M15: `buildBackends()` (runtime.ts) picks key service and partner registry for the API and worker. Mocks are labelled MOCK and must never produce readiness evidence. `PARTNER_REGISTRY=http` + `FIELD_ENCRYPTION_KMS=simulator` run the whole stack against mocks.
- M19: `packages/insights` and `apps/api/src/insights.ts` are ADVISORY ONLY. Never import anything that approves, releases, holds, pays, posts or changes state into them (`insights.guard.test.ts`). They may write only `insight` rows and `monitoring_review` exceptions. Any language model goes behind `AdvisoryModel` and sees no personal data.
