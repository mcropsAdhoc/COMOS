# Status and handover

Written at M14. Read this first; it points to everything else.

## In one paragraph
Mnada coordinates cross-border B2B settlement between licensed partners: it nets opposite payments, sends only the difference across the border, keeps books and an audit trail, and never holds client money or tokens (R1). **Everything runs against simulators. There is no live mode (R8)**, and `/console/readiness` correctly says "not ready". What remains is work only people and outside parties can do.

## Try it
`docs/simulator/index.html` is a self-contained, in-browser simulator of mock transfers (open it in any browser, no server). It mirrors the engine's money rules (fee rounded up, recipient amount rounded down, offset = the smaller direction) and the lifecycle, including screening hits, wrong amounts, liquidity shortage and unknown payout results. It is a teaching aid with sample rates, not the real system; the real portal runs with `npm run up` or `npm run e2e`.

## Mocks
Everything not yet confirmed has a labelled mock (partner banks over the wire protocol, a key service, a pager) except the things that must be real documents. See `docs/mocks.md` and decision 0015.

## Advisory intelligence
Explains payments in plain words, flags unusual payments for review, ranks exceptions and forecasts flows, all advisory and none able to act. See `docs/ai-native.md` and decision 0019. Value claims against competitors are hypotheses to test in the pilot.

## Reading the past
`GET /v1/ops/ledger/as-of?at=` rebuilds the books as they stood at a past moment (decision 0016). It is not database recovery.

## What exists
| Area | Where |
|---|---|
| Payments, ledger, state machine, idempotency, outbox | `packages/domain`, `packages/ledger`, `apps/api/src/{payments,ledger,settlement,outbox}.ts` |
| Organisations, verification, screening, policy (default-deny), approvals | `packages/policy`, `apps/api/src/{organisations,screening,policy-store,approvals}.ts` |
| Quotes, pools, local settlement; netting, residual transfers, reconciliation | `apps/api/src/{quotes,netting,statements}.ts`, `packages/netting` |
| Portal and operations console | `apps/web` |
| Pilot readiness: metrics, alerts, integrity checks, backups, restore drill, load test, rehearsal | decision 0008, `docs/observability.md`, `docs/runbooks/` |
| Stablecoin leg with depeg handling and a no-double-pay fallback | decision 0009, `docs/runbooks/stablecoin.md` |
| Sealed-bid liquidity auction (gated by a legal opinion) | decision 0010, `docs/runbooks/liquidity-auction.md` |
| Audit checkpoints, approved stablecoin limits | decision 0012 |
| Shared rate limit, stuck-attempt closure, HTTP adapter scaffold, deployment checks | decision 0013, `docs/deployment.md`, `docs/partners/wire-protocol.md` |
| Field-encryption key rotation | decision 0014, `docs/runbooks/key-rotation.md` |
| Conformance suites for partners, stablecoin providers, liquidity providers | `apps/api/src/conformance.ts` |
| Threat model, penetration-test brief | `docs/security/` |

14 migrations, 19 decision records, 15 runbooks, and a system audit (`docs/AUDIT.md`). Run `npm run check` (lint, typecheck, unit tests), `npm run e2e` (browser), `npm run load`, `npm run rehearse`, `npm run verify:deploy`.

## What only people can supply (R8 blocks live money until these exist)
| Item | Who | Blocks |
|---|---|---|
| Written legal opinion on licensing and permitted activity, per country | Counsel | Go-live |
| A separate opinion on whether running the auction needs a licence | Counsel | Turning the auction on |
| Opinion on the stablecoin leg in each country, and regulator approvals | Counsel, regulators | Any stablecoin use |
| Signed agreements with each licensed partner, at both ends of each corridor | Founders | Any real partner |
| Independent penetration test (brief: `docs/security/pentest-scope.md`) | Security firm | Go-live |
| Go-live sign-offs: legal, compliance, technical (three different people) | Named owners | Go-live |
| Data hosting location per country; screening and identity providers; who funds pools; name clearance | Founders (plan §13) | Production setup |

Enter documents and sign-offs through the administration page (two administrators each). The readiness page then shows them as done.

## What needs an outside party's material
| Item | Needed | Then |
|---|---|---|
| First real partner adapter | The partner's API specification and sandbox | Adapt `HttpPartnerAdapter`, run all three conformance suites against the sandbox |
| Stablecoin provider | Specification and sandbox, including an honest `cancel` | Same |
| Liquidity providers for the auction | Specification, sandbox, agreements | Same |

## What needs infrastructure
Managed key service (rotation is built; the service is not), point-in-time recovery, TLS and an edge proxy, an alert destination, a metrics scraper, a secret store, a real OIDC provider. See `docs/deployment.md`.

## Not verified
`docker build` and Compose have never run (no Docker daemon was available); the portal image was never built. The OIDC client is proven only against the development provider. Load figures are from a 4-CPU development machine and are not a capacity claim.

## Known limits (documented where they arise)
The routine audit check cannot see damage to rows older than its last checkpoint, so a full pass runs daily. Sealed auction bids are readable by the worker while it collects them. A staff database login can use the re-key door on two tables. Whether Mnada needs its own licence for the stablecoin and auction roles is a legal question the code does not answer.

## If you only do five things next
1. Start counsel on the legal opinion; it gates everything.
2. Choose the first corridor's partners and ask each for its API specification and a sandbox.
3. Pick the cloud, key service and identity provider.
4. Commission the penetration test using the brief.
5. Run `npm run up` and `npm run smoke -- http://localhost:3000` once on a machine with Docker, and tell me what breaks.
