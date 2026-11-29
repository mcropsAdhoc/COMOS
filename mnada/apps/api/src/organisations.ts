import { appendAudit } from './audit.js';
import { type Principal } from './auth.js';
import { requireRole } from './authz.js';
import { type Db, withTransaction } from './db.js';
import type { CurrencyCode } from '@mnada/shared';

export type KybStatus = 'pending' | 'in_review' | 'verified' | 'rejected' | 'suspended';
export type RiskTier = 'low' | 'medium' | 'high' | 'prohibited';
export interface OrganisationView {
  id: string; legalName: string; country: string; registrationNumber: string;
  kybStatus: KybStatus; screeningStatus: string; riskTier: RiskTier;
}
type Row = { id: string; legal_name: string; country: string; registration_number: string; kyb_status: KybStatus; screening_status: string; risk_tier: RiskTier };
const view = (r: Row): OrganisationView => ({
  id: r.id, legalName: r.legal_name, country: r.country.trim(), registrationNumber: r.registration_number,
  kybStatus: r.kyb_status, screeningStatus: r.screening_status, riskTier: r.risk_tier,
});
const COLS = 'id, legal_name, country, registration_number, kyb_status, screening_status, risk_tier';

/** Onboarding starts an unverified organisation. Only Mnada operations or an administrator may create one. */
export async function createOrganisation(db: Db, p: Principal, input: { legalName: string; country: string; registrationNumber: string }): Promise<OrganisationView> {
  requireRole(p, 'mnada_operations', 'administrator');
  return withTransaction(db, async (tx) => {
    const r = await tx.query<Row>(
      `INSERT INTO organisation (legal_name, country, registration_number) VALUES ($1,$2,$3) RETURNING ${COLS}`,
      [input.legalName, input.country, input.registrationNumber]);
    const org = view(r.rows[0]!);
    await appendAudit(tx, { actorId: p.userId, actorRole: 'mnada_operations', action: 'organisation.created', entityType: 'organisation', entityId: org.id, payload: { country: org.country } });
    return org;
  }, { kind: 'staff' });
}

/** KYB decisions belong to compliance. Verification additionally needs a clear screening result (database-enforced, R5). */
export async function setKybStatus(db: Db, p: Principal, organisationId: string, to: KybStatus, reason: string): Promise<OrganisationView> {
  requireRole(p, 'compliance_officer');
  return withTransaction(db, async (tx) => {
    const r = await tx.query<Row>(`UPDATE organisation SET kyb_status = $2 WHERE id = $1 RETURNING ${COLS}`, [organisationId, to]);
    if (!r.rows[0]) throw new Error(`organisation ${organisationId} not found`);
    await appendAudit(tx, { actorId: p.userId, actorRole: 'compliance_officer', action: 'organisation.kyb_changed', entityType: 'organisation', entityId: organisationId, payload: { to, reason } });
    return view(r.rows[0]);
  }, { kind: 'staff' });
}

export async function setRiskTier(db: Db, p: Principal, organisationId: string, tier: RiskTier, reason: string): Promise<OrganisationView> {
  requireRole(p, 'compliance_officer');
  return withTransaction(db, async (tx) => {
    const r = await tx.query<Row>(`UPDATE organisation SET risk_tier = $2 WHERE id = $1 RETURNING ${COLS}`, [organisationId, tier]);
    if (!r.rows[0]) throw new Error(`organisation ${organisationId} not found`);
    await appendAudit(tx, { actorId: p.userId, actorRole: 'compliance_officer', action: 'organisation.risk_tier_changed', entityType: 'organisation', entityId: organisationId, payload: { tier, reason } });
    return view(r.rows[0]);
  }, { kind: 'staff' });
}

export async function getOrganisation(db: Db, p: Principal, id: string): Promise<OrganisationView | null> {
  const scope = p.roles.some((r) => r !== 'business_maker' && r !== 'business_approver') ? { kind: 'staff' as const } : { kind: 'tenant' as const, organisationId: p.organisationId ?? '' };
  return withTransaction(db, async (tx) => {
    const r = await tx.query<Row>(`SELECT ${COLS} FROM organisation WHERE id = $1`, [id]);
    return r.rows[0] ? view(r.rows[0]) : null;
  }, scope);
}

export interface MembershipInput {
  userId: string;
  organisationId: string | null;
  role: 'business_maker' | 'business_approver' | 'partner_operator' | 'mnada_operations' | 'compliance_officer' | 'administrator';
  /** One limit per currency. A currency with no limit means no authority in that currency. */
  paymentLimits?: Array<{ amount: bigint; currency: CurrencyCode }>;
  /** Shorthand for a single limit. */
  paymentLimit?: { amount: bigint; currency: CurrencyCode };
}

/** Granting a role is an administrator action and is audited. */
export async function addMembership(db: Db, p: Principal, m: MembershipInput): Promise<string> {
  requireRole(p, 'administrator');
  return withTransaction(db, async (tx) => {
    await tx.query('INSERT INTO app_user (id) VALUES ($1) ON CONFLICT DO NOTHING', [m.userId]);
    const r = await tx.query<{ id: string }>(
      `INSERT INTO membership (user_id, organisation_id, role) VALUES ($1,$2,$3) RETURNING id`, [m.userId, m.organisationId, m.role]);
    for (const l of [...(m.paymentLimits ?? []), ...(m.paymentLimit ? [m.paymentLimit] : [])]) {
      await tx.query('INSERT INTO membership_limit (membership_id, currency, amount) VALUES ($1,$2,$3)', [r.rows[0]!.id, l.currency, l.amount.toString()]);
    }
    await appendAudit(tx, { actorId: p.userId, actorRole: 'administrator', action: 'membership.granted', entityType: 'membership', entityId: r.rows[0]!.id, payload: { role: m.role, organisationId: m.organisationId } });
    return r.rows[0]!.id;
  }, { kind: 'staff' });
}
