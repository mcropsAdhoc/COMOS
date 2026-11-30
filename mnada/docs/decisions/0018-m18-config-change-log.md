# 0018: M18, a log and an alert for direct configuration changes

The M17 audit accepted a risk: route costs, pool minimums, partner licence dates and rails, memberships and limits, corridors and most feature flags have no API and no two-person control, so they change only through direct database access. That trust stays, but it is no longer silent.

- **Log:** a trigger on those seven tables writes every insert, update and delete to `config_change` (append-only): old row, new row, database user, application name, client address.
- **Alert:** `config_changed_directly` stays open while any change is unacknowledged. Routine membership inserts made through the application do not alert (that is how users are added); updates and deletes always do, as do inserts into the other tables.
- **Acknowledge:** only an administrator, with a note of at least 10 characters naming who asked and why (`POST /v1/admin/config-changes/acknowledge`), recorded in an append-only table and in the audit log. Administrators and compliance can read the log (`GET /v1/admin/config-changes`). The seed acknowledges its own rows.
- Runbook: `docs/runbooks/config-change.md`.

**Limits:** this is a detective control. Someone with full database control (the table owner or a superuser) could disable the trigger; the integrity and audit-chain checks, backups and database-level logging outside this system are the answer to that. The preventive fix remains moving these tables to the approved-configuration pattern before real use.

**F8** (intermittent slow database tests in the full suite): a second case (the ledger property test taking 28 s against a 20 s limit) points to CPU contention between the tests and the database on one 4-core machine. The suite now leaves a core free and allows 30 s per test. Three clean runs follow; that is evidence, not proof, so it stays open.
