# 0002 — M0 stack departures from the plan

Date: 2026-11-29. Status: accepted.

- **Query builder deferred.** Plan §2 lists a typed query builder. M0 uses `pg` directly with parameterised SQL.
  One will be added in M1 when the ledger needs real query volume.
- **Zod used for config, not yet for OpenAPI.** Route schemas and OpenAPI generation arrive with the first real
  `/v1` routes in M2.
- **TypeScript 5.9, not 7.** The newest TypeScript major is not yet supported by typescript-eslint; revisit later.
- **Testcontainers deferred.** DB tests run against `TEST_DATABASE_URL` (CI service container, or any disposable
  Postgres) in an isolated schema. Testcontainers can replace this without changing the tests.
- **Node 22 (LTS line).** `engines` is `>=22`.
- **Worker and web are empty placeholders** until M1 (outbox worker) and M5 (portal).
