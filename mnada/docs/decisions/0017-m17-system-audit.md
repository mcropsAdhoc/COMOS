# 0017: M17, system audit and its fixes

The audit measured the system instead of re-reading what had been claimed. Method and results are in `docs/AUDIT.md`. Fixes made in this milestone:

1. **Four tables could be rewritten by the staff database role** (raw webhooks, the exception queue, liquidity provider approvals, statement imports). Migration 0012 adds guards: what was recorded stays recorded; the few fields that legitimately change change once. Tests prove each (`audit-guards.db.test.ts`).
2. **The HTTP authorization boundary had no exhaustive test.** `authz-matrix.test.ts` now calls every route with no credentials, a garbage token, and every role it does not admit. Any 2xx or 5xx to the wrong caller fails the build, and a new route is audited automatically. It found nothing wrong.
3. **Documentation drift** (counts of migrations, decision records, runbooks) is now checked by a test, so the handover document cannot silently go stale.
4. One existing test closed an exception with a one-word resolution; the new guard rightly refused it, and the test now closes it properly.

Accepted and documented rather than changed: see the "Accepted risks" section of `docs/AUDIT.md`.

Open: finding F8 (one unexplained intermittent failure of the restore test under full-suite load). Not fixed because the cause is unknown; it is recorded rather than hidden.
