import type { CurrencyCode } from '@mnada/shared';
import { appendAudit } from './audit.js';
import type { Principal } from './auth.js';
import { requireRole } from './authz.js';
import { decryptJson, encryptJson, type KeyProvider } from './crypto.js';
import { type Db, type Queryable, withTransaction } from './db.js';

/**
 * Partner settlement account details (where a residual transfer is sent). Plan §9: two-person control. One administrator
 * enters them, a different one confirms; nothing unconfirmed is ever used. Details are encrypted and bound to their row.
 */
export async function enterPartnerAccount(db: Db, keys: KeyProvider, p: Principal, a: { adapterKey: string; currency: CurrencyCode; details: Record<string, string> }): Promise<string> {
  requireRole(p, 'administrator');
  return withTransaction(db, async (tx) => {
    const id = (await tx.query<{ id: string }>('SELECT gen_random_uuid() AS id')).rows[0]!.id;
    await tx.query('INSERT INTO partner_account (id, adapter_key, currency, account_details, key_id, entered_by) VALUES ($1,$2,$3,$4,$5,$6)',
      [id, a.adapterKey, a.currency, encryptJson(keys, a.details, `partner_account:${id}`), keys.keyId, p.userId]);
    await appendAudit(tx, { actorId: p.userId, actorRole: 'administrator', action: 'partner_account.entered', entityType: 'partner_account', entityId: id, payload: { adapterKey: a.adapterKey, currency: a.currency } });
    return id;
  }, { kind: 'staff' });
}

export async function confirmPartnerAccount(db: Db, p: Principal, id: string): Promise<void> {
  requireRole(p, 'administrator');
  await withTransaction(db, async (tx) => {
    const r = await tx.query('UPDATE partner_account SET confirmed_by = $2, confirmed_at = now() WHERE id = $1', [id, p.userId]);
    if (r.rowCount === 0) throw new Error(`partner account ${id} not found`);
    await appendAudit(tx, { actorId: p.userId, actorRole: 'administrator', action: 'partner_account.confirmed', entityType: 'partner_account', entityId: id });
  }, { kind: 'staff' });
}

/** The newest CONFIRMED account for a partner and currency, decrypted for the payout path only. Unconfirmed means none. */
export async function currentPartnerAccount(q: Queryable, keys: KeyProvider, adapterKey: string, currency: CurrencyCode): Promise<Record<string, string> | null> {
  const r = await q.query<{ id: string; account_details: Buffer; key_id: string }>(
    'SELECT id, account_details, key_id FROM partner_account WHERE adapter_key=$1 AND currency=$2 AND confirmed_by IS NOT NULL ORDER BY created_at DESC LIMIT 1', [adapterKey, currency]);
  const row = r.rows[0];
  return row ? decryptJson<Record<string, string>>(keys, row.key_id, row.account_details, `partner_account:${row.id}`) : null;
}
