# 0008: M6 pilot readiness

## Done
- **Scoped database logins** (`ops/db-roles.sql`, `createScopedPools`): tenant code connects as a login that cannot take the staff role. Closes the known limit in 0006. In `testnet` mode both URLs are required.
- **Hardening:** body limit, rate limits (per org/user/IP), security headers, request ids, log redaction, token-protected metrics, lenient empty JSON bodies (some clients send a JSON content type with no body), malformed JSON gives 400.
- **Observability:** metrics, alert catalog with runbook links and notifier, hourly integrity checks, readiness report.
- **Lock order discipline**, found by the load test: payment, reservation, pool, balance rows sorted by id, then audit. Plus up to four retries on deadlock/serialization failure (counted in a metric). Webhook duplicates racing now report "duplicate" instead of "applied".
- **Screening reuse window** (600 s default) so the sweep does not re-screen the same organisation every pass; the sweep skips payments touched in the last 3 s.
- **Declaring a payout failed** re-asks the partner and refuses when it reports paid, pending, or a different amount. No blind retry; no manual ledger edits.
- **Backups and restore drill** with checksum, optional encryption, scratch restore, integrity and row-count comparison. **Rehearsal** of the unknown-payout runbook (three situations) is a test and a log in `docs/runbooks/rehearsals/`.
- **Conformance suite** for partner adapters; the simulator passes and eight deliberately broken adapters are caught.
- Runbooks, threat model, pentest brief, partner onboarding guide.

## The readiness gate
`GET /v1/ops/readiness` always reports `readyForLiveMoney: false` in this build: live mode does not exist (R8). It lists what is missing or expired: legal opinion, partner agreements, three sign-offs by three different people, pentest report, a recent passing restore drill and rehearsal, conformance results. Evidence is entered by one administrator and confirmed by another; the system stores a reference and a hash, never the document.

## Open (people and infrastructure, not code)
1. A real partner adapter (needs the partner's spec, sandbox and agreement). 2. Written legal opinion, partner agreements, go-live sign-off. 3. Independent penetration test. 4. Key management service for secrets. 5. WAL archiving / point-in-time recovery, and a measured production restore time. 6. Edge/shared rate limiting (the limiter is per process). 7. Incremental audit-chain verification at scale (the check currently walks the chain). 8. Docker and Compose were never run (no daemon here). 9. The OIDC client is proven only against the dev provider. 10. Console pages for alerts and readiness are not built; the endpoints exist.
