# System audit (M17)

Done by measurement: every check below was run against the code at this commit, not recalled.

## What was run
| Check | Result |
|---|---|
| Lint, typecheck, unit tests (`npm run check`) | 45 files, 487 tests pass |
| Browser tests (`npm run e2e`) | 23 pass |
| Load test, unknown-payout rehearsal | pass |
| `npm audit` | 0 vulnerabilities. Outdated: `@types/node`, `playwright`, `typescript` (major versions only, no known issue) |
| Secrets scan (git files for private keys and cloud and chat tokens) | clean (a test runs it on every check) |
| Deployment files (`npm run verify:deploy`) | pass; image build reproduced by hand; compose environment run natively against mocks |
| Lint suppressions | 5, each with a stated reason, none on money code |
| TODO/FIXME in source | none |
| `any` in source | none outside test fixtures |

## Authorization boundary
55 routes. Each was called with no credentials, a garbage token, and every role it does not admit (`authz-matrix.test.ts`): no route answered 2xx or 5xx to a wrong caller. Every `/admin`, `/ops` and `/compliance` route is closed to business users; every administrator-only write is closed to operations, compliance and partner operators.

## Database privileges (read from a freshly migrated database)
- 48 tables. Row-level security on the nine tenant-owned tables; **no** table with an `organisation_id` lacks it.
- The tenant role holds 15 narrow grants, no delete or truncate anywhere, and insert-only on the audit log and outbox.
- No security-definer functions. The staff role may delete from one table only (`rate_window`, the rate-limit counters).
- 16 tables carried no mutation guard. Four were history that should not be rewritable (finding F1 to F4 below) and are now guarded. The rest are mutable by design or configuration (see accepted risks).

## Findings
| # | Finding | Severity | Status |
|---|---|---|---|
| F1 | Raw partner webhooks could be edited or deleted by the staff role | High: they are evidence of what a partner said | Fixed, migration 0012 |
| F2 | The exception queue could be edited, closed without a name or reason, reopened or deleted | High: it is the record of what the system refused to guess | Fixed |
| F3 | Liquidity provider approvals could be edited after confirmation (validity, the person who entered it), letting one person pose as two | High: two-person control | Fixed |
| F4 | Statement imports could be edited or deleted | Medium | Fixed |
| F5 | No exhaustive test of the HTTP authorization boundary | Medium (no defect found) | Test added |
| F6 | Handover document counts could drift from the repository | Low | Test added; counts corrected |
| F7 | The local development database stops when the session restarts (environment, not code) | Low | Noted |
| F8 | One intermittent failure of the encrypted-backup restore test while the whole suite ran in parallel (about 1 in 10 full runs observed). It passed 3 of 3 alone and 2 of 2 in the next full runs. The error was not captured, so the cause is unknown; load on the shared database during the scratch restore is the suspect | Low to medium: if it is a real race in the restore drill, the drill could report a false failure | **Open, mitigated but unproven.** A second slow-test failure (the ledger property test, 28 s against a 20 s limit) appeared in the same kind of full run and passed alone twice, which points to CPU contention with the database on the shared 4-core machine. M18 leaves one core free (`maxWorkers` = cores minus one) and raises the test timeout to 30 s; 3 full runs since were clean at the same speed (about 26 s). That is not proof: one failure in ten runs would need many more runs to show it gone. Capture the error if it recurs |

## Accepted risks (known, not changed)
- **Configuration tables are editable by the staff database role without two-person control:** `rail_cost` (route costs), `pool_account` (minimum levels), `partner` (licence dates and rails), `membership` and `membership_limit` (roles and limits), `feature_flag` (except the auction flag, which is gated by a legal opinion). They have no API route that changes them, so today they change only through direct database access, which is the same trust placed in that role everywhere. **Since M18** every change is logged in an append-only table and raises an alert until an administrator acknowledges it (decision 0018); the preventive fix is still to move them to approved configuration. A change here should go through the approved-configuration pattern (as fees and stablecoin limits do) before real use.
- Tenants can read `partner` and `feature_flag` rows (names, licence references, which features are on). Low sensitivity; reduce if partner identity must be private.
- The staff database login can use the key-rotation door on two tables (decision 0014).
- The routine audit check cannot see damage to rows older than its checkpoint; the daily full pass does (decision 0012).

## Not audited
No independent penetration test (the brief is `docs/security/pentest-scope.md`). No line-by-line review of every source file. No review of dependency provenance beyond `npm audit`. No performance testing beyond the load test (4-CPU development machine). `docker build` and Compose have never run. Nothing was verified against a real partner, key service or identity provider, because none is connected.
