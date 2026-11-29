import { appendAudit } from './audit.js';
import { decryptJson, encryptJson, type KeyProvider } from './crypto.js';
import { type Db, withTransaction } from './db.js';

/** Every table that holds field-encrypted data, and the associated data (AAD) that binds each ciphertext to its own row. */
const TABLES = [
  { table: 'beneficiary', aad: (id: string) => `beneficiary:${id}` },
  { table: 'partner_account', aad: (id: string) => `partner_account:${id}` },
] as const;

export interface RotationResult { rotated: number; alreadyCurrent: number; unreadable: Array<{ table: string; id: string; reason: string }> }

/** How many encrypted rows sit under each key id: when the old ones are all zero, the old key may be retired. */
export async function fieldKeyUsage(db: Db): Promise<Record<string, Record<string, number>>> {
  const out: Record<string, Record<string, number>> = {};
  for (const t of TABLES) out[t.table] = Object.fromEntries((await db.query<{ key_id: string; n: number }>(`SELECT key_id, count(*)::int AS n FROM ${t.table} GROUP BY key_id`)).rows.map((r) => [r.key_id, r.n]));
  return out;
}

/**
 * Re-encrypts everything not under the current key. Safe to stop and re-run: each row is changed in its own small transaction, and a row already under
 * the current key is never touched. For every row it decrypts with the key id stored beside it, encrypts under the current key, DECRYPTS THE RESULT AND
 * COMPARES, and only then writes. A row it cannot read (missing old key, damaged data) is reported and left exactly as it was.
 * The database accepts the change only inside a transaction that declares a re-key, and only for the ciphertext and key id.
 */
export async function rotateFieldKeys(db: Db, keys: KeyProvider, opts: { batch?: number; dryRun?: boolean } = {}): Promise<RotationResult> {
  const batch = opts.batch ?? 200; const result: RotationResult = { rotated: 0, alreadyCurrent: 0, unreadable: [] };
  for (const t of TABLES) {
    result.alreadyCurrent += (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t.table} WHERE key_id = $1`, [keys.keyId])).rows[0]!.n;
    const skip: string[] = [];
    for (;;) {
      const rows = (await db.query<{ id: string; account_details: Buffer; key_id: string }>(
        `SELECT id, account_details, key_id FROM ${t.table} WHERE key_id <> $1 AND NOT (id::text = ANY($2)) ORDER BY id LIMIT $3`, [keys.keyId, skip, batch])).rows;
      if (rows.length === 0) break;
      if (opts.dryRun) { result.rotated += rows.length; break; }
      for (const r of rows) {
        try {
          const plain = decryptJson<unknown>(keys, r.key_id, r.account_details, t.aad(r.id));
          const fresh = encryptJson(keys, plain, t.aad(r.id));
          if (JSON.stringify(decryptJson<unknown>(keys, keys.keyId, fresh, t.aad(r.id))) !== JSON.stringify(plain)) throw new Error('re-encrypted data does not match');
          const changed = await withTransaction(db, async (tx) => {
            await tx.query("SELECT set_config('app.rekey', 'on', true)");
            const u = await tx.query(`UPDATE ${t.table} SET account_details = $2, key_id = $3 WHERE id = $1 AND key_id = $4`, [r.id, fresh, keys.keyId, r.key_id]);   // a concurrent rotation changes nothing
            if (u.rowCount) await appendAudit(tx, { actorId: 'system', actorRole: null, action: 'keys.rotated', entityType: t.table, entityId: r.id, payload: { from: r.key_id, to: keys.keyId } });
            return u.rowCount ?? 0;
          }, { kind: 'staff' });
          result.rotated += changed;
        } catch (e) { skip.push(r.id); result.unreadable.push({ table: t.table, id: r.id, reason: e instanceof Error ? e.message : 'unreadable' }); }
      }
    }
  }
  return result;
}
