# 0004 — M2 choices and departures

Date: 2026-11-29. Status: accepted.

1. **Policy signature.** Plan §5 shows `evaluate(input)`. The implementation is `evaluate(input, snapshot)`: the engine stays pure, and
   the caller supplies a freshly loaded snapshot of corridors, approvals, partners and flags. `input` gains optional `linkedCountries`
   (the plan's "no linked leg or rebalancing that serves a country without approval"). The decision carries a `policyVersion`
   (engine version + hash of the snapshot) which is written to the audit event of every gated step.
2. **Where the gate runs.** On payment creation, on `-> QUOTED` and again on `-> PAYOUT_INSTRUCTED`. Denials are audited on their own
   connection (the denied transaction rolls back). R2 is additionally enforced in the database (`stablecoin_permitted`) as a backstop.
3. **R5 coverage.** Organisation verified AND screened clear is checked on `SUBMITTED`, `QUOTED`, `APPROVED`, `PAYOUT_INSTRUCTED`;
   beneficiary screened clear on `QUOTED`, `APPROVED`, `PAYOUT_INSTRUCTED`. A newer screening result overrides an older one, and a hit,
   review or unknown on a verified organisation suspends it automatically. A provider timeout is `unknown`, which blocks.
4. **Two-person control done so far:** regulator approvals (enter + confirm by different administrators, database CHECK) and maker-checker
   on payments. *Not yet two-person:* partner bank details, fee changes and manual ledger entries (plan §9). Fees and manual entries do
   not exist yet; partner and corridor configuration changes only through migrations/seeds until an admin flow is built (M5/M6).
5. **Tenant isolation.** PostgreSQL row-level security on `payment`, `beneficiary`, `organisation`, `membership`, applied by
   `SET LOCAL ROLE mnada_app` plus `app.org_id`/`app.scope` settings. Superusers and table owners bypass RLS by design (migrations,
   tests, worker). The settings are session variables, so the boundary protects against application bugs, not against someone able to
   run arbitrary SQL as `mnada_app`. M6 should add separate login roles and remove broad grants (tracked in the M6 checklist).
   `mnada_app` currently has INSERT/UPDATE on most tables; `feature_flag`, `corridor`, `partner` are read-only to it and
   `audit_event` exposes only `(seq, hash)`.
6. **Field encryption.** AES-256-GCM with the beneficiary id as AAD behind a `KeyProvider` interface. `LocalKeyProvider` is
   simulator-only; production needs a managed key service adapter (not invented here).
7. **Screening.** `ScreeningProvider` interface in `packages/adapters`; `ScreeningSimulator` in `packages/simulators` (clear, hit, review,
   timeout, error; scriptable). The full set of simulator failure modes (wrong amount, out-of-order webhook, ...) arrives with the payout
   and collection adapters in M3.
8. **Limits.** Maker and approver limits live on `membership` in one currency. A missing limit means no authority. A maker's limit caps
   what they may create; an approver's limit caps what they may approve.
9. **Not built in M2:** document upload (`POST /organisations/{id}/documents`, needs a `DocumentStore` adapter), cursor pagination
   (only `/v1/corridors` lists anything and it is tiny), per-organisation rate limits, `/v1/ops/*`, webhooks, quotes (M3).
10. **Payment schema change.** `organisation_ref` (text) was replaced by `organisation_id` (uuid, FK) in migration 0003. No data existed.
