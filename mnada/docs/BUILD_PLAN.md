# Mnada: build plan for Claude Code

Version 0.1, 29 November 2026. Working name. This is a plan for software that does not exist yet. No partner, licence or regulator approval is in place.

## 0. How to use this file

1. Create an empty repository and save this file as `docs/BUILD_PLAN.md`.
2. Start Claude Code in the repository root and paste:

> Read docs/BUILD_PLAN.md in full. Create CLAUDE.md from section 3. Then propose your approach for Milestone 0 only, list anything ambiguous, and wait for my approval before writing code.

3. Run one milestone per session or branch. Do not start the next until its acceptance checks pass.
4. Record every departure from this plan in `docs/decisions/` as a short decision record.

## 1. What we are building

Instant B2B cross-border settlement for East African businesses. A buyer pays in local currency to a licensed partner at home. The supplier is paid in local currency by a licensed partner abroad, from money already held there. Mnada instructs, matches, records and reconciles.

**Phase 1:** local-currency settlement. Opposite-direction payments offset each other. Only the unmatched balance crosses the border, through banks or regional rails.

**Phase 2:** a stablecoin leg between licensed entities, switched on one corridor at a time, only where approved.

**Later:** a liquidity auction, where approved providers bid to fund unmatched balances. "Mnada" means auction. Do not build it before Milestone 7.

### Non-negotiable rules

These are product requirements. Enforce them in code and tests.

| # | Rule |
|---|---|
| R1 | Mnada never holds client money or tokens. Licensed partners do. |
| R2 | No stablecoin on any payment or rebalancing that touches a country without recorded approval. |
| R3 | Corridor policy is default-deny. Unknown corridor, expired approval or missing record means blocked. |
| R4 | A payout is never instructed until funding is confirmed and destination liquidity is reserved. |
| R5 | No payment passes without completed business verification and screening. |
| R6 | Ledger entries are append-only and balanced. Corrections are new entries. |
| R7 | No user interface text calls Mnada a bank, wallet or licensed provider. |
| R8 | Until written go-live sign-off, the system runs only against simulators and testnets. |

### Users

| Role | Needs |
|---|---|
| Business maker | Create payments, upload invoices, see status |
| Business approver | Approve above a limit; cannot approve own payment |
| Partner operator | Confirm receipts and payouts, reconcile |
| Mnada operations | Handle exceptions and netting runs |
| Compliance officer | Review alerts, hold or release, file reports outside the system |
| Administrator | Corridors, fees, limits, approvals (two-person change) |

### Out of scope for now

Consumer accounts, card payments, lending, FX speculation, token issuance, self-custody wallets, mobile apps.

## 2. Architecture

Start as a modular monolith. Split services only when there is a measured reason.

```
Web portal ──┐
Partner API ─┼─► API layer ─► Domain modules ─► PostgreSQL
Ops console ─┘                     │
                                   ├─ Outbox ─► Worker ─► Adapters
                                   │            (bank, mobile money, PAPSS,
                                   │             screening, FX, stablecoin)
                                   └─ Audit log
```

### The five layers as modules

| Layer | Module | Responsibility |
|---|---|---|
| Portal and API | `portal`, `api` | Onboarding, quotes, instructions, reconciliation views |
| Verification and compliance | `identity`, `screening` | Business checks, sanctions, documents, risk score |
| Liquidity engine | `quotes`, `liquidity`, `netting` | Rates, pool reservations, matching |
| Settlement rails | `rails`, `policy` | Route choice; stablecoin only if policy allows |
| Local payout network | `adapters/*` | Banks, mobile money, licensed partners |

Shared: `ledger`, `payments`, `audit`, `auth`, `notifications`.

### Default stack

Change only with a decision record.

- TypeScript, strict mode, current Node.js LTS
- Fastify, with Zod schemas that generate the OpenAPI document
- PostgreSQL, SQL migrations, a typed query builder
- Postgres-backed job queue and transactional outbox
- Next.js for the portal and operations console
- Vitest, Testcontainers, Playwright, property-based tests (fast-check)
- Docker Compose for local development; GitHub Actions for CI
- OpenID Connect login with multi-factor for every privileged role

Verify current library versions and APIs from official documentation before installing.

### Repository layout

```
apps/        api/  worker/  web/
packages/    domain/  ledger/  policy/  netting/  adapters/  simulators/  shared/
db/          migrations/  seeds/
docs/        BUILD_PLAN.md  decisions/  runbooks/  api/
tests/       e2e/  scenarios/
```

## 3. CLAUDE.md to create

```markdown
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

## Commands
(fill in during Milestone 0)
```

## 4. Domain model

### Core tables

| Table | Key fields |
|---|---|
| `organisation` | legal name, country, registration number, KYB status, risk tier |
| `user`, `membership` | role, organisation, MFA status, payment limit |
| `beneficiary` | owner organisation, payout method, account details (encrypted), screening status |
| `partner` | country, type, licence reference, licence expiry, adapter key |
| `corridor` | source country, destination country, currencies, enabled, limits |
| `approval` | country, rail, reference, evidence file, valid from/to, entered by, confirmed by |
| `quote` | rate, rate source, fee, expiry, route |
| `payment` | organisation, beneficiary, quote, amounts, state, idempotency key |
| `document` | payment, type, storage key, hash |
| `screening_result` | subject, provider, outcome, reviewed by |
| `pool_account` | partner, currency, minimum level |
| `reservation` | pool, payment, amount, state, expiry |
| `ledger_account`, `journal`, `entry` | double entry, per currency |
| `netting_batch`, `netting_item` | window, partner pair, gross, offset, residual |
| `rail_transfer` | rail, external reference, state, amount |
| `outbox`, `audit_event` | append-only |

The ledger records positions held **at partners**. It is not a balance held by Mnada. Reconcile it against partner statements daily.

### Payment states

```
DRAFT → SUBMITTED → SCREENING → QUOTED → APPROVED → AWAITING_FUNDS
      → FUNDED → RESERVED → PAYOUT_INSTRUCTED → PAID → RECONCILED

Side states: ON_HOLD (compliance), REJECTED, EXPIRED, PAYOUT_UNKNOWN,
             PAYOUT_FAILED → REFUND_PENDING → REFUNDED
```

- Only listed transitions are legal. Everything else throws.
- A quote that expires before funding needs a new quote and fresh approval.
- `PAYOUT_UNKNOWN` is resolved by querying the partner, never by blind retry.

### Ledger invariants

1. Each journal balances to zero in every currency.
2. A cross-currency payment uses two balanced sets joined by an FX position account.
3. Pool available = confirmed balance − active reservations, and never below zero.
4. Rebuilding balances from entries gives the same result as stored balances.

## 5. Corridor policy engine

One pure function, called at quote time and again immediately before any external instruction:

```ts
evaluate(input: {
  sourceCountry: string; destinationCountry: string;
  rail: 'local_netting' | 'bank' | 'papss' | 'stablecoin';
  amount: Money; organisationRiskTier: string; at: Date;
}): { allowed: boolean; reasons: string[]; policyVersion: string }
```

For `stablecoin`, **every** condition must hold: feature flag on; current approval for both countries; approved token for the corridor; licensed entity with unexpired licence at each end; no linked leg or rebalancing that serves a country without approval.

Seed data (a starting position from desk research, to be confirmed by counsel):

| Country | Stablecoin at launch | Note |
|---|---|---|
| Uganda | Blocked | No framework; licensed firms barred from converting crypto to mobile money |
| Kenya | Blocked | Licensing law in force; no Mnada licence or licensed partner yet |
| Rwanda | Blocked | Law and sandbox exist; no application made |
| Tanzania | Blocked | Rules pending |
| All others | Blocked | |

Required test: no configuration without two-person-confirmed approvals can produce a stablecoin transfer.

## 6. Netting and liquidity

- Work per partner pair and currency pair, on a configurable window.
- Convert both directions at the rates locked on each payment; track FX differences in their own account.
- `offset = min(total A→B, total B→A)` in a common reference value; `residual` is the rest.
- Netting never delays a payout that has reserved liquidity. It decides what crosses the border afterwards.
- Reserve before payout; release on failure or expiry.
- Alert when a pool falls below its minimum. If liquidity is short, stop quoting that direction.
- Residual route is chosen by policy and cost: bank, PAPSS where both partners support it, or stablecoin where allowed.

Plan for one-way corridors. Formal goods trade suggests the most that could offset is about 88% on Kenya–Tanzania, 45% on Uganda–Kenya and up to 25% on Kenya–Rwanda. Real customer flow will differ and starts lower. The engine must work at 0% offset.

Fees are configuration, not constants. Planning assumption: 0.35% net, with 0.15% as a stress case.

## 7. Adapters

```ts
interface PayoutAdapter {
  capabilities(): Capabilities;
  instruct(req: PayoutRequest, idempotencyKey: string): Promise<AdapterResult>;
  status(externalRef: string): Promise<AdapterStatus>;
  statement(from: Date, to: Date): Promise<StatementLine[]>;
  verifyWebhook(headers: Headers, body: Uint8Array): WebhookEvent;
}
```

Also define `CollectionAdapter`, `FxRateProvider`, `ScreeningProvider`, `StablecoinRail` and `DocumentStore`.

Each needs a simulator that can produce: success, delay, rejection, timeout, duplicate webhook, out-of-order webhook, wrong amount and statement mismatch.

Real integrations come only after a partner supplies specifications and sandbox access. `StablecoinRail` runs on a simulator, then a public testnet behind a licensed provider's sandbox. Mnada does not manage private keys.

## 8. API surface (v1)

```
POST /v1/organisations            POST /v1/organisations/{id}/documents
POST /v1/beneficiaries            GET  /v1/corridors
POST /v1/quotes                   POST /v1/payments
POST /v1/payments/{id}/approve    GET  /v1/payments/{id}
GET  /v1/payments/{id}/events     GET  /v1/statements
POST /v1/webhooks/{adapter}       GET  /v1/ops/exceptions
POST /v1/ops/netting-runs         POST /v1/admin/approvals
```

Require idempotency keys on writes, cursor pagination, a single error format, signed webhooks and per-organisation rate limits.

## 9. Security, privacy and compliance

- Tenant isolation enforced in the database as well as the application; test cross-tenant access.
- Encrypt account details and identity documents at field or object level. Keys in a managed key service.
- Redact personal data from logs.
- Two-person control for approvals, partner bank details, fee changes and manual ledger entries.
- Carry originator and beneficiary information through every transfer, so travel-rule duties can be met.
- Configurable transaction monitoring: velocity, structuring, round-tripping, mismatched invoice, reused invoice.
- Data retention periods and data location are configuration, pending legal advice for each country.
- AI risk scoring may only add review flags. It cannot approve, release or clear anything, and every score keeps its inputs and reasons.
- Threat model before Milestone 4; independent penetration test before real money.

## 10. Milestones

Done means: tests pass in CI, docs updated, and a short demo script works from a clean checkout.

### M0. Foundations
Monorepo, Docker Compose, CI, migrations, currency table, `Money` type, auth skeleton, audit log, CLAUDE.md.
**Accept:** one command starts everything; CI runs lint, typecheck and tests; float money is rejected by type and lint rules.

### M1. Ledger and payment state machine
Double-entry ledger, state machine, idempotency, outbox.
**Accept:** property tests hold ledger invariants over random sequences; illegal transitions fail; replaying a request creates nothing new.

### M2. Organisations, verification and policy
Onboarding, roles, maker-checker, beneficiaries, screening simulator, policy engine, approvals.
**Accept:** unverified businesses cannot pay; self-approval is impossible; every stablecoin request is blocked on seed data.

### M3. Quotes, pools and local settlement
FX provider simulator, quotes with expiry, collection and payout adapters, reservations.
**Accept:** a Uganda to Kenya payment runs end to end on simulators; failure cases end in a defined state with balanced books.

### M4. Netting, residuals and reconciliation
Netting runs, residual instructions, statement import, exception queue.
**Accept:** scenarios at 0%, 45% and 100% offset reconcile to the minor unit; an injected mismatch is surfaced.

### M5. Portal and operations console
Business portal, approvals, status timeline, operations and compliance screens, CSV statements.
**Accept:** Playwright covers onboarding to paid; usable on a small phone screen over a slow connection.

### M6. Pilot readiness
Observability, alerts, backups with a restore drill, runbooks, load test, security fixes, first real partner adapter.
**Accept:** restore drill succeeds; unknown-payout runbook is rehearsed; written legal opinion, partner agreements and go-live sign-off are on file.

### M7. Stablecoin leg (testnet, then approved sandbox)
`StablecoinRail`, on and off ramp through a licensed provider, depeg and chain-failure handling, fallback to bank rail.
**Accept:** testnet transfer reconciles; removing any approval stops new transfers; an in-flight failure falls back without paying twice.

### Later. Liquidity auction
Sealed bids from approved providers to fund a residual: amount, direction, deadline; lowest all-in cost wins; settlement through the same ledger and policy engine. Start only after legal advice on whether running it needs a licence.

## 11. Test scenarios to automate

1. Buyer pays the wrong amount.
2. Funds arrive after the quote expired.
3. Payout times out, then turns out to have succeeded.
4. Same webhook delivered five times.
5. Sanctions match after funding but before payout.
6. Destination pool runs short with payments queued.
7. Approval expires between quote and instruction.
8. Currency moves sharply between netting and residual transfer.
9. Partner statement shows a payment Mnada does not know about.
10. Worker crashes between the database commit and the external call.

## 12. Measures for the pilot

Time from funded to paid (the 15-minute figure is a design target, not a proven one), share of payments needing manual work, offset ratio, pool turnover and pre-funding needed, all-in cost against the customer's current method, reconciliation breaks.

## 13. Decisions needed from the founders

| Question | Blocks | Default until answered |
|---|---|---|
| Which infrastructure already exists, and who owns it (including any third-party stablecoin technology)? | M0 | Build from scratch; copy no outside code |
| First corridor and first licensed partner at each end? | M3 to M6 | Uganda–Kenya on simulators |
| Who funds destination pools, and on what terms? | M4 | Partner-owned pools, simulated |
| Which identity and screening providers? | M2, M6 | Simulator |
| Where must data be hosted? | M6 | Local development only |
| Who signs off go-live (legal, compliance, technical)? | M6 | No live money |
| Is "Mnada" cleared as a name? | Public launch | Internal code name |
