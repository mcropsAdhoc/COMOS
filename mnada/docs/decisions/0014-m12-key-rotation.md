# 0014: M12, field-encryption key rotation

The plan has no M12. After M11 the largest remaining gap that code can close was that the system supported exactly one encryption key and no way to change it.

## What changed
- `KeyRing`: one current key and any number of older ones, each with an id; ciphertext carries its key id. Configured with `FIELD_ENCRYPTION_KEY_ID` and `FIELD_ENCRYPTION_OLD_KEYS`.
- `rotateFieldKeys` / `npm run rotate-keys [--dry-run]`: re-encrypts beneficiary and partner-account details under the current key, one small transaction per row, safe to stop and re-run, verifying each result decrypts to the same data before writing and writing an audit event per row. Unreadable rows (an old key missing, damaged or swapped data) are reported and left untouched.
- Migration 0011 gives the two immutability guards one narrow door for a declared re-key: ciphertext and key id only, only to a different key id, staff role only.
- Runbook `docs/runbooks/key-rotation.md`.

## Limits
- The database cannot read plaintext, so it cannot prove a re-key preserved the data. The job's own check does, and the audit log records each row. A staff database login that sets the re-key flag by hand could replace ciphertext on those two tables: that is the same trust already placed in that login, now written down here.
- Keys still come from configuration. A managed key service (KMS/HSM) behind `KeyProvider` is still needed for production-like use; this makes rotating a key operational, not a key service.
- Backups taken under an old key need that key as long as they are kept.
