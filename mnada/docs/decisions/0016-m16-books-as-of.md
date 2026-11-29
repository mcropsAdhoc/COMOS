# 0016: M16, the books as of a past moment

The plan has no M16. Point-in-time recovery needs infrastructure (WAL archiving) that code cannot supply, but one real part of the need is answerable in code: reading the books as they were. Because journals and entries are append-only (R6), the balance of every account at a past moment is the sum of the entries in journals created by then.

- `balancesAsOf(db, at)` and `GET /v1/ops/ledger/as-of?at=` (staff). A future time is refused.
- Tested: the as-of view at two earlier moments equals the live balances recorded at those moments, "as of now" equals the live books, before anything existed there is nothing, and every as-of view balances to zero in each currency. Breaking the time filter fails the test.

**Not** a recovery: it uses the data as it is now, so it cannot restore lost rows, and it covers the ledger only. Real point-in-time recovery (WAL archiving, a measured restore time) is still infrastructure to provide; see `docs/runbooks/backup-restore.md`.
