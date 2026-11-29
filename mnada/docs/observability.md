# Observability

- **Health:** `/livez` (process), `/readyz` (database reachable), `/healthz`. None of them need auth.
- **Metrics:** `/metrics` (Prometheus text). Needs `METRICS_TOKEN` as a bearer token; without a token configured the route returns 404. Labels are low-cardinality (route templates, states); no ids, amounts or personal data.
- **Business alerts:** `GET /v1/ops/alerts` (staff). The worker evaluates them every 30 s (`ALERTS_EVERY_SECONDS`), stores them (`alert_event`), and notifies once on open and once on resolve through a signed webhook (`ALERT_WEBHOOK_URL`, `ALERT_WEBHOOK_SECRET`). Each alert carries its runbook path. The catalog lives in `apps/api/src/alerts.ts`.
- **Integrity:** the worker runs the integrity checks hourly (`INTEGRITY_EVERY_SECONDS`); `GET /v1/ops/integrity`, `POST /v1/ops/integrity/run`.
- **Infrastructure rules:** `ops/alerts.yml`.
- **Logs:** JSON (pino). Authorization, cookies, signatures, bodies and personal fields are redacted, and query strings are never logged (tested). Every request has an id (`x-request-id`).

## Objectives (initial, to be revised with real traffic)
- API availability 99.9% monthly. Payment create p95 < 1 s (excluding partner time).
- Unknown payouts resolved or escalated within 30 minutes. Reconciliation run per partner at least daily.
- Measured on a 4-CPU single-process dev machine (`npm run load`, `docs/load/last-run.json`): ~23 payments/s end to end, submit-to-paid p95 3.0 s at 50 concurrent, zero deadlock retries. This is not a production capacity claim.
