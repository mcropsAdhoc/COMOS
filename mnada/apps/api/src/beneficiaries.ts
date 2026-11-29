import { appendAudit } from './audit.js';
import type { Principal } from './auth.js';
import { requireOrgAccess, requireRole, scopeFor } from './authz.js';
import { decryptJson, encryptJson, type KeyProvider } from './crypto.js';
import { type Db, withTransaction } from './db.js';

export interface BeneficiaryInput {
  organisationId: string; name: string; country: string; payoutMethod: 'bank' | 'mobile_money';
  /** Bank or mobile money details. Encrypted before storage; never logged or audited. */
  accountDetails: Record<string, string>;
}
export interface BeneficiaryView { id: string; organisationId: string; name: string; country: string; payoutMethod: string; screeningStatus: string }
type Row = { id: string; organisation_id: string; name: string; country: string; payout_method: string; screening_status: string };
const view = (r: Row): BeneficiaryView => ({ id: r.id, organisationId: r.organisation_id, name: r.name, country: r.country.trim(), payoutMethod: r.payout_method, screeningStatus: r.screening_status });

export async function createBeneficiary(db: Db, keys: KeyProvider, p: Principal, input: BeneficiaryInput): Promise<BeneficiaryView> {
  requireRole(p, 'business_maker');
  requireOrgAccess(p, input.organisationId);
  return withTransaction(db, async (tx) => {
    const id = (await tx.query<{ id: string }>('SELECT gen_random_uuid() AS id')).rows[0]!.id;
    const blob = encryptJson(keys, input.accountDetails, `beneficiary:${id}`);
    const r = await tx.query<Row>(
      `INSERT INTO beneficiary (id, organisation_id, name, country, payout_method, account_details, key_id, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, organisation_id, name, country, payout_method, screening_status`,
      [id, input.organisationId, input.name, input.country, input.payoutMethod, blob, keys.keyId, p.userId]);
    await appendAudit(tx, { actorId: p.userId, actorRole: 'business_maker', action: 'beneficiary.created', entityType: 'beneficiary', entityId: id, payload: { country: input.country, payoutMethod: input.payoutMethod } });
    return view(r.rows[0]!);
  }, scopeFor(p));
}

export async function getBeneficiary(db: Db, p: Principal, id: string): Promise<BeneficiaryView | null> {
  return withTransaction(db, async (tx) => {
    const r = await tx.query<Row>('SELECT id, organisation_id, name, country, payout_method, screening_status FROM beneficiary WHERE id=$1', [id]);
    return r.rows[0] ? view(r.rows[0]) : null;
  }, scopeFor(p));
}

/** Decryption is for the payout adapter path only (partner operators and the system), and is audited. */
export async function revealAccountDetails(db: Db, keys: KeyProvider, p: Principal, id: string): Promise<Record<string, string>> {
  requireRole(p, 'partner_operator', 'mnada_operations');
  return withTransaction(db, async (tx) => {
    const r = await tx.query<{ account_details: Buffer; key_id: string }>('SELECT account_details, key_id FROM beneficiary WHERE id=$1', [id]);
    if (!r.rows[0]) throw new Error(`beneficiary ${id} not found`);
    await appendAudit(tx, { actorId: p.userId, actorRole: 'partner_operator', action: 'beneficiary.details_revealed', entityType: 'beneficiary', entityId: id });
    return decryptJson<Record<string, string>>(keys, r.rows[0].key_id, r.rows[0].account_details, `beneficiary:${id}`);
  }, { kind: 'staff' });
}
