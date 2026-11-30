# Runbook: configuration changed directly in the database

**Alert:** `config_changed_directly` (warning).

Route costs, pool minimums, partner licence dates and rails, memberships and limits, corridors and most feature flags have no API and no two-person control. They are changed only by someone with direct database access. Every such change is written to an append-only log (`config_change`) with the database user, application name and client address.

## What to do
1. `GET /v1/admin/config-changes` (administrator or compliance): read each unacknowledged change, old and new values.
2. For each, find the person who made it and the reason (a ticket, a message). A licence renewal or a planned corridor change is expected; a change nobody can explain is a security incident: treat it as `integrity-failure.md` and rotate the database logins.
3. When every change is explained, an administrator acknowledges them with a note naming who asked and why: `POST /v1/admin/config-changes/acknowledge`. The acknowledgment is recorded and audited; the alert clears.

## Longer term
Before real use, each of these tables should move to the approved-configuration pattern (one administrator enters, a different one confirms), as fees, regulator approvals and stablecoin limits already have. Until then this log and alert are the control.
