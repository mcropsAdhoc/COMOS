# Mnada

> **Start with [`docs/STATUS.md`](docs/STATUS.md)**: what exists, what is left, and who has to supply it.

Instant B2B cross-border settlement orchestration for East Africa. Working name; internal code name only.

**Status: Milestone 5 (portal and operations console, tested in a real browser). Simulators only (R8). Not a bank, wallet or licensed provider (R7).**
No partner, licence or regulator approval is in place, and no part of this code may handle real money.

Read `docs/BUILD_PLAN.md` first, then `CLAUDE.md`.

## Quick start

```bash
npm install
npm run up            # Postgres, migrations and the API on http://localhost:3000
curl localhost:3000/readyz
```

Without Docker, using a local Postgres:

```bash
export DATABASE_URL=postgres://mnada:mnada_dev_only@localhost:5432/mnada
export TEST_DATABASE_URL=$DATABASE_URL
npm run db:migrate
npm run check         # lint + typecheck + tests (what CI runs)
```

## What M0 contains

| Piece | Where |
|---|---|
| `Money` (bigint minor units), currency table, redaction | `packages/shared` |
| Config that refuses any mode other than `simulator`/`testnet` (R8) | `apps/api/src/config.ts` |
| OIDC bearer verification, MFA enforced for privileged roles, default-deny guard | `apps/api/src/auth.ts` |
| Append-only, hash-chained audit log (DB triggers block update/delete/truncate) | `db/migrations`, `apps/api/src/audit.ts` |
| SQL migration runner with checksums | `apps/api/src/migrate.ts` |
| Float-money lint rules | `eslint.config.js` |

## What M1 adds

| Piece | Where |
|---|---|
| Payment state machine (pure) and its SQL twin, checked equal by a test | `packages/domain`, `0002_ledger_payments.sql` |
| Double-entry ledger: balanced per currency, append-only, FX position accounts, reversals | `apps/api/src/ledger.ts` |
| Pools and reservations: reserve before payout, release on expiry, consume atomically | `apps/api/src/ledger.ts` |
| R4 enforced in the database: no RESERVED/PAYOUT_INSTRUCTED without an active reservation | `payment_guard` trigger |
| Idempotent commands: replay returns the stored result and creates nothing | `apps/api/src/idempotency.ts` |
| Transactional outbox, SKIP LOCKED claims, backoff, dead letter, crash recovery | `apps/api/src/outbox.ts` |

## What M2 adds

| Piece | Where |
|---|---|
| Corridor policy engine: pure, default-deny, every stablecoin condition required (R2, R3) | `packages/policy` |
| Organisations, KYB state machine, roles, limits; R5 enforced by triggers | `0003_organisations_policy.sql`, `organisations.ts` |
| Maker-checker: the maker can never approve; approver limits; unset limit = no authority | `payments.ts`, `payment_guard` |
| Screening simulator; timeout = `unknown` = blocked; AI can only flag, never clear | `packages/simulators`, `screening.ts` |
| Two-person regulator approvals (enter + confirm by different administrators) | `approvals.ts`, `approval` table |
| Beneficiaries with AES-256-GCM encrypted account details | `beneficiaries.ts`, `crypto.ts` |
| Tenant isolation in the database (row-level security) with cross-tenant tests | `0003`, `db.ts` (`Scope`) |
| `/v1` routes with Zod validation, idempotency keys, one error format, generated OpenAPI | `routes.ts`, `errors.ts` |
| Dev seed: simulated partners, corridors (only UG<->KE enabled), stablecoin blocked everywhere | `db/seeds/0001_dev.sql` |

## What M3 adds

| Piece | Where |
|---|---|
| FX provider simulator; quotes with fee (rounded up), destination amount (rounded down), expiry, route, policy version | `quotes.ts`, `packages/simulators` |
| Fees as configuration, changed by two administrators | `fees.ts`, `fee_schedule` |
| Collection and payout adapter interfaces; partner simulator with every failure mode (delay, rejection, timeout before/after, duplicate and out-of-order webhooks, wrong amount, statement mismatch) | `packages/adapters`, `packages/simulators` |
| The settlement driver: screening, quote, collect, fund, reserve, instruct, pay, refund; crash-safe via deterministic idempotency keys | `settlement.ts` |
| Signed, deduplicated, order-tolerant partner webhooks | `handleWebhook`, `POST /v1/webhooks/:adapter` |
| Funds received as its own fact; wrong-amount and late funds are held or refunded, never used | `0004_quotes_settlement.sql` |
| Ops exception queue (table; screens come in M5) | `ops_exception` |
| Worker: outbox messages drive each next step; sweeps handle timers, polls, queued liquidity | `worker-main.ts` |

## What M4 adds

| Piece | Where |
|---|---|
| Netting maths: offset = min of the two directions at locked rates, residual = the rest; works at 0% | `packages/netting` |
| Netting runs per partner pair; each payment netted once; closing journal tracks FX differences in their own account | `netting.ts` |
| Residual transfer: route by policy then cost (R2/R3 again), FX-move review, crash-safe, unknown never re-sent | `netting.ts` |
| Statement import (idempotent) and matching to the minor unit; unknown, differing, missing and ahead-of-ledger lines; position breaks | `statements.ts` |
| Exception queue (cursor-paginated, resolvable with a reason); `RECONCILED` only when collection and payout both matched | `exceptions.ts` |
| Two-person partner settlement accounts and fee changes over HTTP | `partner-accounts.ts`, `fees.ts` |
| Least-privilege database roles for tenants and staff | `0005_netting_reconciliation.sql` |

## What M5 adds

| Piece | Where |
|---|---|
| Business portal: payments, quotes and approval, status timeline, recipients, statements with CSV | `apps/web` |
| Operations, compliance and admin console: exceptions, holds, onboarding and KYB, netting, reconciliation, two-person admin | `apps/web/src/app/console` |
| Real OIDC authorization-code + PKCE sign-in, with a development-only identity provider that enforces the second factor | `apps/web/src/lib/oidc.ts`, `apps/api/src/dev-idp.ts` |
| Works with JavaScript off; small-screen and slow-network budgets enforced by tests | `tests/e2e` |
| R7 enforced by source scan and by scanning every page the browser visits | `apps/web/src/copy.test.ts`, `tests/e2e` |

## Running it

```bash
npm install
npm run db:migrate && npm run db:seed                 # needs DATABASE_URL
npm run up                                            # API, worker, identity provider (simulator mode) and portal
# portal: http://localhost:3001   sign-in: http://localhost:8081 (any user id; staff roles need the code 000000)
npm run e2e                                           # builds the portal, starts everything in one process, drives Chromium
```

## Demo script

M5 demo: `npm run e2e` follows one business from onboarding (created by operations, screened and verified by compliance, users added by an
administrator, partner account entered and confirmed by two administrators) through a payment (maker drafts and submits, a different person
approves, the buyer pays, the partners complete it) to a downloaded CSV statement, then netting. It also holds and releases a payment, closes an
exception, checks every screen against the wrong role, and repeats the key screens at 360px on slow 3G and with JavaScript off.

Earlier demos:

M4 demo: `npx vitest run apps/api/src/netting.db.test.ts apps/api/src/reconcile.db.test.ts --reporter=verbose` runs the 0%, 45% and 100% offset
scenarios, each ending with the pools holding only fees to the minor unit, then the injected statement mismatch, the unknown partner line and
the missing line. `docs/decisions/0006-m4-netting-reconciliation.md` explains the accounting.

Earlier demos:

M3 demo: `npx vitest run apps/api/src/settlement.db.test.ts --reporter=verbose` runs Uganda -> Kenya end to end, then each failure scenario.
`docs/decisions/0005-m3-settlement.md` shows the ledger postings for one payment.

Earlier demos:

M2 demo: `npx vitest run apps/api/src/m2.db.test.ts --reporter=verbose` walks R5, maker-checker, the stablecoin chain (every blocked step, then the
fully-configured positive case and revocation), screening rules, encryption and cross-tenant tests.
`curl localhost:3000/v1/openapi.json` shows the generated API document.

M1 demo (needs Postgres and `TEST_DATABASE_URL`): `npx vitest run apps/api/src/ledger.db.test.ts apps/api/src/payments.db.test.ts --reporter=verbose`
shows the invariant property test, the illegal-transition tests and the replay tests.

M0 demo:

1. `npm run up`, then `curl localhost:3000/healthz` returns `{"status":"ok"}`.
2. `curl localhost:3000/v1/whoami` returns 401 with the standard error body.
3. `npm run check` passes.

## Gaps that need people, not code

Everything in plan §13: partners, licences, legal opinion, hosting location, screening providers, sign-off.

## What M6 adds (pilot readiness)
Scoped database logins, rate limits and hardening, metrics and alerts with runbooks, hourly integrity checks, backups with a restore drill,
a load test, a rehearsed unknown-payout runbook, a partner conformance suite, a threat model and pentest brief, and a readiness report.
See `docs/decisions/0008-m6-pilot-readiness.md`, `docs/observability.md`, `docs/runbooks/`, `docs/security/`, `docs/partners/onboarding.md`.

**This build cannot be ready for live money.** No real partner adapter exists, and the legal opinion, partner agreements, independent
pentest and go-live sign-offs are people's work and are still open. The readiness report says so by design.

## What M7 adds (stablecoin leg, simulator only)
A `StablecoinRail` for residual transfers between licensed providers, with depeg and chain-failure handling and a fallback to the bank rail that cannot pay twice.
Mnada holds no tokens or keys. No real testnet or sandbox adapter exists: that needs a provider's spec and agreement. See `docs/decisions/0009-m7-stablecoin-leg.md` and `docs/runbooks/stablecoin.md`.
Stablecoin stays off at launch (flag off, no approvals, no tokens, no licensed providers on seed data).

## What M8 adds (liquidity auction, simulator only)
Sealed-bid auction among approved liquidity providers to execute a residual; lowest all-in debit wins; settled through the same ledger, policy and reconciliation.
Built ahead of the plan's "legal advice first" condition on the founder's instruction, so the condition is enforced in the database instead: it cannot be switched on without a confirmed legal opinion scoped `liquidity_auction`.
See `docs/decisions/0010-m8-liquidity-auction.md` and `docs/runbooks/liquidity-auction.md`.

## What M9 adds (gap closing)
Console pages for alerts and readiness, and conformance suites for the stablecoin rail and for liquidity providers. See `docs/decisions/0011-m9-closing-gaps.md` for what is still open.

## What M10 adds
Paged and checkpointed audit-chain verification (with a daily full pass), two-person-approved stablecoin tolerances, and a console page for auctions and stablecoin tries. See `docs/decisions/0012-m10-audit-checkpoints-and-settings.md`.

## What M11 adds
A database-backed shared rate limit; a two-person, provider-rechecked way to close a stuck stablecoin attempt; an HTTP partner adapter scaffold with a fake partner server (not any real partner's API); deployment files checked by tests, a smoke script and a deployment guide; and administration and netting screens for stablecoin limits, provider approvals, go-live evidence, auctions and attempt closures.
See `docs/decisions/0013-m11-leftovers-adapter-scaffold-deployment-ui.md`, `docs/deployment.md`, `docs/partners/wire-protocol.md`.

## What M12 adds
Field-encryption key rotation: a key ring, a re-encryption job (`npm run rotate-keys`) that verifies every row and can be stopped and re-run, a narrow database door for it, and a runbook. See `docs/decisions/0014-m12-key-rotation.md`. A managed key service is still needed.

## What M15 adds
Mock backends for everything not yet confirmed: a registry that talks the wire protocol to mock partner hosts (with a pretend bank screen), a mock key service with wrapped keys, a mock pager, and compose services for them. See `docs/mocks.md` and `docs/decisions/0015-m15-mocks.md`. Legal documents, sign-offs and the pentest are deliberately not mocked.

## What M19 adds (AI-native advisory components)
A payment explainer, transaction monitoring that flags for review without holding, exception triage and a flow forecast with its own stated error. Advisory only, structurally unable to act. See `docs/ai-native.md` and `docs/decisions/0019-m19-advisory-intelligence.md`.

## What M20 adds
Invoice number and amount on a payment with two advisory checks (reuse, mismatch), reviewers' verdicts on flags, a random audit sample of unflagged payments, and a quality report with a suggested threshold. See `docs/decisions/0020-m20-invoices-and-feedback.md`.
