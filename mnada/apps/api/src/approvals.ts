import type { Rail } from '@mnada/policy';
import { appendAudit } from './audit.js';
import type { Principal } from './auth.js';
import { requireRole } from './authz.js';
import { type Db, withTransaction } from './db.js';

export interface ApprovalInput { country: string; rail: Rail; reference: string; evidenceFile: string; validFrom: Date; validTo: Date }

/** Step one of two-person control: an administrator records the regulator approval. It grants nothing yet. */
export async function enterApproval(db: Db, p: Principal, a: ApprovalInput): Promise<string> {
  requireRole(p, 'administrator');
  return withTransaction(db, async (tx) => {
    const r = await tx.query<{ id: string }>(
      'INSERT INTO approval (country, rail, reference, evidence_file, valid_from, valid_to, entered_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id',
      [a.country, a.rail, a.reference, a.evidenceFile, a.validFrom, a.validTo, p.userId]);
    await appendAudit(tx, { actorId: p.userId, actorRole: 'administrator', action: 'approval.entered', entityType: 'approval', entityId: r.rows[0]!.id, payload: { country: a.country, rail: a.rail } });
    return r.rows[0]!.id;
  }, { kind: 'staff' });
}

/** Step two: a different administrator confirms. The database refuses the same person (CHECK constraint). */
export async function confirmApproval(db: Db, p: Principal, approvalId: string): Promise<void> {
  requireRole(p, 'administrator');
  await withTransaction(db, async (tx) => {
    const r = await tx.query('UPDATE approval SET confirmed_by = $2, confirmed_at = now() WHERE id = $1', [approvalId, p.userId]);
    if (r.rowCount === 0) throw new Error(`approval ${approvalId} not found`);
    await appendAudit(tx, { actorId: p.userId, actorRole: 'administrator', action: 'approval.confirmed', entityType: 'approval', entityId: approvalId });
  }, { kind: 'staff' });
}

/** Revocation takes effect immediately: the next policy evaluation blocks (R3). Any administrator may revoke. */
export async function revokeApproval(db: Db, p: Principal, approvalId: string, reason: string): Promise<void> {
  requireRole(p, 'administrator', 'compliance_officer');
  await withTransaction(db, async (tx) => {
    const r = await tx.query('UPDATE approval SET revoked_by = $2, revoked_at = now() WHERE id = $1', [approvalId, p.userId]);
    if (r.rowCount === 0) throw new Error(`approval ${approvalId} not found`);
    await appendAudit(tx, { actorId: p.userId, actorRole: 'administrator', action: 'approval.revoked', entityType: 'approval', entityId: approvalId, payload: { reason } });
  }, { kind: 'staff' });
}
