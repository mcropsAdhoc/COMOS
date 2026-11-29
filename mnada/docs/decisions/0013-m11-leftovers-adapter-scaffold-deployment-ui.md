# 0013: M11, code leftovers, adapter scaffold, deployment readiness, operator UI

Requested by the founder: "the code leftovers, real-adapter scaffolding, deployment readiness and a UI". "A UI" was read as screens for the administrative and operational actions that previously existed only as API calls.

## Code leftovers
- **Shared rate limit** (`RATE_LIMIT_STORE=database`): a one-minute window counted in `rate_window`, so the quota holds across API processes. It costs one small write per request, is opt-in, and falls back to the per-process limit if the database cannot be reached rather than failing requests.
- **Closing a stuck stablecoin attempt**, designed rather than shortcut: operations write what the provider confirmed (30+ characters); a *different administrator* confirms; at that moment the provider is asked again and the request is **refused if it reports the transfer paid**; otherwise the attempt is closed as failed and the transfer goes to the bank rail with a new key. If the provider pays anyway, reconciliation raises `paid_after_attempt_ended`. Every step is audited. This remains the only place a person can set aside a provider's own answer, and it needs two people.

## Real-adapter scaffold
`HttpPartnerAdapter` (`packages/adapters/src/http.ts`) plus a fake partner server (`packages/simulators/src/http-server.ts`) speaking Mnada's own **reference wire protocol** (`docs/partners/wire-protocol.md`). **It is not any real partner's API** and nothing real is integrated: no specification exists in this repository. What it fixes in place for every future partner: https only; signed requests and verified responses; the idempotency key on every write; **writes are never retried** and anything unclear (timeout, 5xx, 429, bad signature, malformed body) throws as an unknown result; reads retry; amounts only as digit strings into bigint; refusal (4xx with a reason) is the only "nothing was done". The full conformance suite passes over a real HTTP connection, including a lost answer before and after the partner acted. The adapter is **not wired into the server**: R8 keeps the registry simulator-only until go-live.

## Deployment readiness
- Dockerfile: copies every workspace manifest, has a health check on `/livez`. Compose: persistent database volume, restarts, health ordering. `.env.example` now documents every setting the code reads; `deploy.test.ts` fails on an undocumented or stale setting, a secret in compose, a root image, an unpinned image, or a command that does not exist.
- `npm run smoke -- <url> [metrics token]` checks a running deployment (probes, headers, no CORS, JSON 401, bad token, metrics closed/open, body limit), and is itself tested.
- The API image's install, build and final-stage layout were reproduced by hand (no Docker daemon): `npm ci`, `tsc -b`, prune, then all 10 migrations and the seed applied from that layout.
- `docs/deployment.md` states what is and is not verified and lists the infrastructure code cannot supply (key service, PITR, TLS, alert destination, secret store).

## Operator UI
Administration page: stablecoin limits, liquidity-provider approvals and go-live evidence, each entered by one administrator and confirmed by another (pending items listed with the existing ones). Evidence uses a file chooser: the document's fingerprint is computed on the server from the chosen file and **the file is not kept**. Netting page: "ask approved providers to bid" and "propose closing a stuck stablecoin transfer". The closure confirmation says plainly when it was refused.

## Not verified or still open
`docker build` and Compose were not run; the portal image is unbuilt. The netting-page bid button was untested at first; M13 added a browser test (the harness can now pause its engine to hold the planned-but-not-sent state). The proposal-to-close form for a stablecoin transfer is covered at API level and by the administration confirmation test, but its button has only a negative browser check (absent unless a stablecoin transfer is in flight). Real partners, legal opinion, agreements, penetration test, sign-offs, key management service and point-in-time recovery remain people and infrastructure work.
