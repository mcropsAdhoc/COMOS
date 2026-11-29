# Runbook: backup and restore

## Targets (to be agreed; these are the design assumptions)
- **RPO** (data we can lose): 5 minutes. Needs **WAL archiving / point-in-time recovery** on the production database. This repo cannot provide it; it is infrastructure. Until it exists the real RPO is the age of the last dump.
- **RTO** (time to recover): 1 hour.

## Backups
```bash
npm run backup           # pg_dump custom format, sha256 sidecar, optional AES-256 (BACKUP_PASSPHRASE)
```
Keep copies off the database host and in another region. Encrypt at rest; the passphrase is held by two people, not in the repo.

## Restore drill (run at least monthly, and before any go-live)
```bash
npm run restore-drill    # verifies checksum, restores to a scratch database, runs integrity checks, compares row counts, drops the scratch database
```
The result is recorded as a `drill_run` and counts as readiness evidence only if recent and passing. A failing drill is an incident.
Measured on the dev dataset: see `docs/load/last-run.json` and the drill output (duration recorded per run); production time must be measured on production-sized data.

## Real restore
1. Declare an incident. Stop writers.
2. Restore to a NEW database; run integrity checks; compare with the last known counts.
3. Switch connections; re-run reconciliation for every partner (statements are the truth about partners).
4. Anything between the backup and the incident is recovered from partner statements and the outbox, never invented.
