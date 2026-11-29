# Runbook: rotating the field-encryption key

Beneficiary and partner-account details are encrypted per field. Each row stores the id of the key that encrypted it, so several keys can be live at once during a rotation. The key itself belongs in a secret store (and, in a production-like environment, in a managed key service: not built yet; see `docs/deployment.md`).

## When
Scheduled (at least yearly), after anyone with access to the key leaves, and at once if the key may have been exposed.

## Steps
1. **Back up first** (`npm run backup`, then `npm run restore-drill`). Keep the backup passphrase and the OLD key somewhere separate: a backup is unreadable without the key it was taken under.
2. **Make the new key**: 32 random bytes, base64 (`openssl rand -base64 32`). Give it a new id (letters, digits, `.` `_` `-`), for example `2027-01`.
3. **Configure** the API, the worker and the job with:
   - `FIELD_ENCRYPTION_KEY` = the new key, `FIELD_ENCRYPTION_KEY_ID` = its id
   - `FIELD_ENCRYPTION_OLD_KEYS` = `oldid:oldkeybase64` (comma-separate several)
   Roll the API and worker. New data is now written under the new key and old data stays readable.
4. **See what will change**: `npm run rotate-keys -- --dry-run`. It prints how many rows sit under each key.
5. **Rotate**: `npm run rotate-keys`. It re-encrypts row by row in small transactions, checks each result decrypts to the same data before writing, and writes an audit event per row. It is safe to stop and run again.
6. **Check** the printout: `unreadable: 0`, and the `after` line shows only the new key id. Run the integrity check.
7. **Only now retire the old key**: remove it from `FIELD_ENCRYPTION_OLD_KEYS`, roll, and destroy it everywhere EXCEPT backups taken under it (keep those keys for as long as you keep those backups).

## If rows are unreadable
The job leaves them untouched and exits non-zero. Causes: an old key missing from `FIELD_ENCRYPTION_OLD_KEYS` (add it and re-run), or damaged or swapped data (the ciphertext is bound to its own row, so a swapped value does not decrypt). Do **not** retire any key while rows are unreadable. Damaged data is an integrity incident (`integrity-failure.md`); restore the row from a backup.

## What the database allows
Encrypted details are immutable. The only door is a transaction that declares a re-key and changes just the ciphertext and the key id, and only to a different key id. Only the staff role can use it. The database cannot read the data, so the job's own check is what proves nothing changed.

## Sealed auction bids
They are encrypted under the key current at the time and live for minutes. Keep the old key in the ring until no auction is open.
