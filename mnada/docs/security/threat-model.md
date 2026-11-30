# Threat model (written at M6; the plan wanted it before M4, and that was late)

Scope: the API, worker, database, portal, and the interfaces to partners. Method: STRIDE per boundary, then the money-loss paths ranked first.

## Assets
1. Correctness of the books and the audit log. 2. Payment instructions (a forged or repeated one moves money). 3. Customer and beneficiary personal data. 4. Partner credentials and webhook secrets. 5. Availability of settlement.

## Boundaries and threats

| Boundary | Threat | Control in the repo | Residual risk |
|---|---|---|---|
| Internet → API | Unauthenticated access | JWT (`jose`), every route authorises server-side; portal role checks only choose screens | Key management service not built; keys come from config |
| | Cross-tenant data access | Row-level security under role `mnada_app`; separate DB logins (`mnada_api_tenant`/`mnada_api_staff`, NOINHERIT) so tenant code cannot take the staff role | Operators with the database superuser can read all (process control) |
| | Brute force / flooding | Per-org/user/IP token-bucket limits, 256 KB body limit | Limiter is per process; use an edge limiter in front when scaled out |
| | Injection | Parameterised SQL only; Zod validation on every input | Needs independent test |
| | Info leak via logs | pino redaction; query strings dropped; log-secrets test | Review new log lines in code review |
| Partner → webhook | Forged "payment succeeded" | Signature check on the raw body, event id dedupe, state machine, amount compared exactly | Real partner schemes unknown until specs exist |
| | Replay / reorder | Event id uniqueness, sequence handling, deferred events | |
| API → partner | Double payout on retry | Deterministic idempotency key, intent committed before call, timeout = UNKNOWN, resolved via `status()`; manual "declare failed" re-asks the partner and refuses if it paid | Depends on each partner honouring idempotency (conformance suite proves it) |
| | Wrong amount paid | Exact minor-unit match; mismatch becomes an exception, nothing posted | |
| Insider | Single admin changes fees, approvals, partner accounts | Maker-checker and two-person confirm enforced by DB constraints | Collusion of two administrators |
| | Editing history | Append-only tables with triggers; hash-chained audit log | Superuser can disable triggers: DB access must be audited outside the app |
| | Maker approves own payment | DB constraint | |
| Stablecoin leg | Sending over stablecoin without approval; paying twice on fallback; depeg loss | R2 trigger on every stablecoin try; one live-or-paid try per transfer; fallback only after a confirmed cancel or reported failure, with a new key; peg check before sending; reconciliation flags a payment after a closed try | Provider honesty; token and chain risk sit with the provider; peg price comes from the provider |
| Liquidity auction | Rigged or leaked bids; wrong winner; provider charges more than bid; unapproved provider paid; running it without legal clearance | Bids encrypted and committed, sealed by trigger until the deadline; DB refuses any winner but the lowest valid bid; approval and licence re-checked at close and at instruction; agreed debit enforced on settlement; flag and inserts need a confirmed legal opinion | Plaintext visible to the worker process while collecting; provider collusion outside the system |
| Partner HTTP channel | Spoofed answer; replayed or retried instruction; plain-http downgrade; float rounding | Signed requests and verified responses; keys on every write; writes never retried; https only; digit-string amounts into bigint | Shared secret custody; real partners may use different schemes |
| Manual stablecoin closure | A person overriding a provider; closing something that paid | Two people, written evidence, provider asked again and refusal if paid, reconciliation flags payment after closure | Collusion of operations and an administrator |
| Advisory intelligence | A score or suggestion acting on its own; personal data reaching a model; reviewers over-trusting a score; flag fatigue; a precise-looking forecast that is wrong | Structural: no import or write that can act (guard test); append-only `insight` with inputs and model version; personal-data guard before any model call; scores are flags in a queue, never holds; forecast shows its own measured error and refuses on thin history | Automation bias and fatigue are human factors: measure reviewer agreement in the pilot; the guard is pattern-based, not a data-protection review |
| Compliance | Paying an unverified or sanctioned party | R5 backstop in DB: verified and screened; screening error = unknown = not clear | Screening provider is a simulator in this build |
| | Stablecoin rails used for customers | R2 backstop trigger | |
| Operations | Mistaken manual action | Evidence required; two roles; irreversible steps have confirmation; runbooks | Training |
| Supply chain | Malicious dependency | `npm audit` in CI, lockfile | Add provenance and pinning policy |
| Availability | DB loss | Backups, restore drill, integrity checks | PITR is infrastructure, not built |
| Web | XSS/CSRF | Server components, no client state, httpOnly cookie, SameSite, security headers, server actions origin check | Needs pentest |

## Money-loss paths, in order
1. Duplicate payout (mitigated by keys + status check + conformance). 2. Payout for funds not received (state machine + pool floor + R4). 3. Wrong amount (exact matching). 4. Unauthorised instruction (authz + maker-checker). 5. Ledger tampering (append-only + hash chain + integrity check).

## Not covered
Physical security, partner-side compromise, key custody (needs an HSM/KMS), insider with infrastructure access, DDoS beyond the application limiter. These need owners before live money (R8).
