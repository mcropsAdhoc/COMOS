# Deployment guide

**Scope.** This build runs only in `simulator` or `testnet` mode (R8). There is no live mode, so this guide is for a staging or testnet environment. Moving to live money is a code change made after the go-live checklist (`/console/readiness`) is met, and it is a decision record, not a setting.

## What was and was not verified
- **Verified here (no Docker daemon available):** the install-and-build steps of the API image were reproduced by hand with the Dockerfile's exact file list (`npm ci`, `tsc -b`, `npm prune --omit=dev`), and the resulting final-stage layout applied all 10 migrations and the seed against a fresh database. `deploy.test.ts` checks the files statically. `smoke.ts` checks a running API.
- **Not verified here:** `docker build`, `docker compose up`, and the portal image. CI runs `docker build` for the API; the portal image and Compose have never been run. Run `npm run up` once and `npm run smoke -- http://localhost:3000` before trusting them.

## Components
| Component | Command | Notes |
|---|---|---|
| API | `node apps/api/dist/server.js` | Stateless; run several. `/livez`, `/readyz`, `/metrics` |
| Worker | `node apps/api/dist/worker-main.js` | Run **one or more**; claims are safe to repeat. Drives payments, netting, reconciliation, alerts, integrity checks, auctions |
| Migrations | `node apps/api/dist/migrate-cli.js` | Run once per release, before the API. Idempotent; checksummed |
| Portal | Next.js (`Dockerfile.web`) | Needs the API and an OIDC provider |
| Database | PostgreSQL 16 | See below |
| Identity provider | a real OIDC provider | `dev-idp` is simulator-only and refuses to start otherwise |

## Infrastructure that code cannot provide
| Need | Why | Status |
|---|---|---|
| **Managed key service (KMS/HSM)** | `FIELD_ENCRYPTION_KEY` is a local key. Production-like environments need the `KeyProvider` seam backed by a KMS. Rotating the local key is supported (`docs/runbooks/key-rotation.md`) | Rotation built; KMS not built |
| **Point-in-time recovery** | `npm run backup` is a dump; real RPO needs WAL archiving | Not built; see `docs/runbooks/backup-restore.md` |
| **TLS and an edge proxy** | The API speaks plain HTTP. Terminate TLS in front, set `TRUST_PROXY=true` only behind a proxy that sets `X-Forwarded-For` | Yours |
| **Edge rate limiting** | `RATE_LIMIT_STORE=database` gives one quota across processes; a proxy-level limit is still wise for floods | Optional |
| **Alert destination** | Without `ALERT_WEBHOOK_URL`, alerts reach only the log, which wakes nobody | Yours |
| **Metrics scraper** | Scrape `/metrics` with `METRICS_TOKEN`; rules in `ops/alerts.yml` | Yours |
| **Secret store** | Every value marked secret below | Yours |

## Settings
Every setting the code reads is listed, with its default, in `.env.example` (a test fails if it is not). The ones that matter outside development:

| Setting | Rule |
|---|---|
| `MNADA_MODE` | `simulator` or `testnet`. Testnet **requires** `DATABASE_URL_TENANT` and `DATABASE_URL_STAFF` |
| `DATABASE_URL`, `_TENANT`, `_STAFF` | Three different logins. Create them with `ops/db-roles.sql`. Tenant code cannot take the staff role |
| `FIELD_ENCRYPTION_KEY`, `_KEY_ID`, `_OLD_KEYS` | 32 bytes, base64, secret; the id is stored beside every encrypted value; old keys stay listed until `npm run rotate-keys` has finished. Losing it makes encrypted fields unreadable: back it up separately |
| `OIDC_*` | Issuer, audience and JWKS of the real provider. Staff roles need MFA (`amr`) |
| `METRICS_TOKEN` | At least 24 characters. Unset means `/metrics` does not exist |
| `ALERT_WEBHOOK_URL`, `ALERT_WEBHOOK_SECRET` | The secret is at least 16 characters; deliveries are signed |
| `TRUST_PROXY` | `true` only behind a trusted proxy |
| `RATE_LIMIT_STORE` | `database` when running more than one API instance |
| `STABLECOIN_*`, `AUCTION_*` | Defaults; a two-person-approved stablecoin setting overrides the stablecoin ones. The stablecoin and auction features are off by default and gated by approvals and a legal opinion |

## Order of a release
1. Take a backup and run `npm run restore-drill` (record the result).
2. Run migrations. Check `integrity` afterwards (`POST /v1/ops/integrity/run`).
3. Roll the API, then the worker, then the portal.
4. `npm run smoke -- <api url> <metrics token>`; every line must say PASS.
5. Watch `/console/alerts` for ten minutes.

## Rolling back
Migrations are forward-only. Roll the application back to the previous image only if the previous version can read the new schema (the migrations so far add tables and columns and tighten guards; read each one). Otherwise restore from the pre-release backup into a new database and re-run reconciliation for every partner.

## Before pointing anything at a real partner
The adapter scaffold (`HttpPartnerAdapter`) is not wired in. See `docs/partners/onboarding.md` and `docs/partners/wire-protocol.md`; the registry change is a reviewed code change that belongs to the first real integration.
