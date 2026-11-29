# Mnada

Instant B2B cross-border settlement orchestration for East Africa. Working name; internal code name only.

**Status: Milestone 0 (foundations). Simulators only (R8). Not a bank, wallet or licensed provider (R7).**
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

## Demo script

1. `npm run up`, then `curl localhost:3000/healthz` returns `{"status":"ok"}`.
2. `curl localhost:3000/v1/whoami` returns 401 with the standard error body.
3. `npm run check` passes.

## Gaps that need people, not code

Everything in plan §13: partners, licences, legal opinion, hosting location, screening providers, sign-off.
