import { assertTransition, isPaymentState, type PaymentState } from '@mnada/domain';
import { evaluate, type PolicyDecision, type Rail } from '@mnada/policy';
import { type CurrencyCode, type Money, money, toJson, type MoneyJson } from '@mnada/shared';
import type pg from 'pg';
import { appendAudit } from './audit.js';
import { AuthError, type Principal } from './auth.js';
import { requireOrgAccess, requireRole, scopeFor } from './authz.js';
import { type Db, type Scope, withTransaction } from './db.js';
import { idempotent, type IdempotentResult } from './idempotency.js';
import { enqueue } from './outbox.js';
import { loadSnapshot } from './policy-store.js';

export interface Actor { id: string; role: string }

export interface PaymentView {
  id: string;
  organisationId: string;
  beneficiaryId: string | null;
  makerId: string;
  approverId: string | null;
  sourceCountry: string;
  destinationCountry: string;
  rail: Rail;
  amount: MoneyJson;
  quoteId: string | null;
  /** Money has been received at the source partner (in any amount). Separate from state FUNDED. */
  fundsReceived: boolean;
  receivedAmount: string | null;
  state: PaymentState;
  heldFrom: PaymentState | null;
  version: number;
}

export class PaymentNotFoundError extends Error {
  constructor(id: string) { super(`payment ${id} not found`); this.name = 'PaymentNotFoundError'; }
}
export class VersionConflictError extends Error {
  constructor(id: string, expected: number, actual: number) {
    super(`payment ${id} is at version ${actual}, not ${expected}`);
    this.name = 'VersionConflictError';
  }
}
export class PolicyDeniedError extends Error {
  constructor(public readonly decision: PolicyDecision) {
    super(`policy denied: ${decision.reasons.join('; ')}`);
    this.name = 'PolicyDeniedError';
  }
}
export class MakerCheckerError extends Error {
  constructor(message: string) { super(message); this.name = 'MakerCheckerError'; }
}
export class LimitExceededError extends Error {
  constructor(message: string) { super(message); this.name = 'LimitExceededError'; }
}

const COLS = 'id, organisation_id, beneficiary_id, maker_id, approver_id, source_country, destination_country, rail, amount, currency, state, held_from, version, quote_id, funds_received_at, received_amount';
type Row = {
  id: string; organisation_id: string; beneficiary_id: string | null; maker_id: string; approver_id: string | null;
  source_country: string; destination_country: string; rail: Rail; amount: string; currency: CurrencyCode;
  state: string; held_from: string | null; version: number;
  quote_id: string | null; funds_received_at: Date | null; received_amount: string | null;
};
const view = (r: Row): PaymentView => {
  if (!isPaymentState(r.state)) throw new Error(`corrupt state ${r.state}`);
  return {
    id: r.id, organisationId: r.organisation_id, beneficiaryId: r.beneficiary_id, makerId: r.maker_id, approverId: r.approver_id,
    sourceCountry: r.source_country.trim(), destinationCountry: r.destination_country.trim(), rail: r.rail,
    amount: toJson(money(BigInt(r.amount), r.currency)), quoteId: r.quote_id, fundsReceived: r.funds_received_at !== null,
    receivedAmount: r.received_amount, state: r.state,
    heldFrom: r.held_from && isPaymentState(r.held_from) ? r.held_from : null, version: r.version,
  };
};

/** Policy gate: evaluated on a fresh snapshot at quote time and again immediately before any external instruction. */
export interface Route { organisationId: string; sourceCountry: string; destinationCountry: string; rail: Rail; amount: Money }
export async function policyGate(tx: pg.PoolClient, p: Route, at: Date): Promise<PolicyDecision> {
  const org = await tx.query<{ risk_tier: string }>('SELECT risk_tier FROM organisation WHERE id = $1', [p.organisationId]);
  const decision = evaluate({
    sourceCountry: p.sourceCountry, destinationCountry: p.destinationCountry, rail: p.rail,
    amount: p.amount, organisationRiskTier: org.rows[0]?.risk_tier ?? 'unknown', at,
  }, await loadSnapshot(tx));
  if (!decision.allowed) throw new PolicyDeniedError(decision);
  return decision;
}

/** Denials are audited on their own connection, because the denied transaction rolls back. */
async function auditDenial(db: Db, actor: Actor, entityId: string, stage: string, err: PolicyDeniedError): Promise<void> {
  await withTransaction(db, (tx) => appendAudit(tx, {
    actorId: actor.id, actorRole: actor.role, action: 'policy.denied', entityType: 'payment', entityId,
    payload: { stage, reasons: err.decision.reasons, policyVersion: err.decision.policyVersion },
  })).catch(() => undefined);
}

async function memberLimit(tx: pg.PoolClient, userId: string, organisationId: string, role: 'business_maker' | 'business_approver', currency: string): Promise<{ amount: bigint; currency: string } | null> {
  const m = await tx.query<{ id: string }>('SELECT id FROM membership WHERE user_id=$1 AND organisation_id=$2 AND role=$3', [userId, organisationId, role]);
  if (!m.rows[0]) throw new AuthError(403, `no ${role} membership in this organisation`);
  const l = await tx.query<{ amount: string }>('SELECT amount FROM membership_limit WHERE membership_id=$1 AND currency=$2', [m.rows[0].id, currency]);
  return l.rows[0] ? { amount: BigInt(l.rows[0].amount), currency } : null;
}

/** No limit recorded means no authority: a limit must be set explicitly, in the payment's currency. */
function withinLimit(limit: { amount: bigint; currency: string } | null, amount: Money, what: string): void {
  if (!limit) throw new LimitExceededError(`no ${what} limit is set for this user in ${amount.currency}`);
  if (amount.amount > limit.amount) throw new LimitExceededError(`amount exceeds the ${what} limit`);
}

export interface CreatePaymentRequest {
  principal: Principal;
  organisationId: string;
  beneficiaryId: string;
  amount: Money;
  sourceCountry: string;
  destinationCountry: string;
  rail: Rail;
  idempotencyKey: string;
  /** Optional: what this payment pays. Used only to flag reuse and mismatch for a person; it never blocks a payment. */
  invoice?: { reference: string; amount?: bigint };
  now?: Date;
}

/** A maker creates a DRAFT. Replaying the same key returns the same payment and creates nothing new. */
export async function createPayment(db: Db, req: CreatePaymentRequest): Promise<IdempotentResult<PaymentView>> {
  requireRole(req.principal, 'business_maker');
  requireOrgAccess(req.principal, req.organisationId);
  const actor = { id: req.principal.userId, role: 'business_maker' };
  try {
    return await idempotent(db, `payment.create:${req.organisationId}`, req.idempotencyKey,
      { b: req.beneficiaryId, a: toJson(req.amount), s: req.sourceCountry, d: req.destinationCountry, r: req.rail, u: actor.id, ...(req.invoice ? { i: req.invoice.reference, ia: req.invoice.amount?.toString() ?? null } : {}) },
      async (tx) => {
        withinLimit(await memberLimit(tx, actor.id, req.organisationId, 'business_maker', req.amount.currency), req.amount, 'maker');
        // R2/R3: checked before anything is written, so the caller gets the reasons rather than a bare constraint error.
        const decision = await policyGate(tx, req, req.now ?? new Date());
        const r = await tx.query<Row>(
          `INSERT INTO payment (organisation_id, beneficiary_id, maker_id, amount, currency, source_country, destination_country, rail, idempotency_key, invoice_reference, invoice_amount)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING ${COLS}`,
          [req.organisationId, req.beneficiaryId, actor.id, req.amount.amount.toString(), req.amount.currency, req.sourceCountry, req.destinationCountry, req.rail, req.idempotencyKey, req.invoice?.reference ?? null, req.invoice?.amount?.toString() ?? null]);
        const p = view(r.rows[0]!);
        await appendAudit(tx, { actorId: actor.id, actorRole: actor.role, action: 'payment.created', entityType: 'payment', entityId: p.id, payload: { state: p.state, amount: p.amount, rail: p.rail, policyVersion: decision.policyVersion } });
        await enqueue(tx, 'payment.state_changed', { paymentId: p.id, from: null, to: p.state, version: p.version }, `payment:${p.id}:v${p.version}`);
        return p;
      }, scopeFor(req.principal));
  } catch (err) {
    if (err instanceof PolicyDeniedError) await auditDenial(db, actor, req.organisationId, 'create', err);
    throw err;
  }
}

export interface TransitionRequest {
  paymentId: string;
  to: PaymentState;
  actor: Actor;
  idempotencyKey: string;
  /** Optimistic concurrency: fail if the payment has moved on since the caller read it. */
  expectedVersion?: number;
  reason?: string;
  now?: Date;
  /** Set only by approvePayment. */
  approverId?: string;
  /** Set only when (re)quoting. */
  quoteId?: string;
}

/**
 * The only way a payment changes state. Under a row lock it checks the machine, runs the policy gate where
 * required, updates the row (database triggers re-check R2, R4, R5 and maker-checker), writes an audit event
 * and enqueues an outbox message, atomically. This is the system-level entry point; people go through
 * transitionPaymentAs, which adds role checks.
 */
export async function transitionPayment(db: Db, req: TransitionRequest, scope?: Scope): Promise<IdempotentResult<PaymentView>> {
  try {
    return await idempotent(db, `payment.transition:${req.paymentId}`, req.idempotencyKey,
      { to: req.to, expectedVersion: req.expectedVersion, reason: req.reason, approver: req.approverId },
      (tx) => applyTransition(tx, req), scope);
  } catch (err) {
    if (err instanceof PolicyDeniedError) await auditDenial(db, req.actor, req.paymentId, `transition:${req.to}`, err);
    throw err;
  }
}

const GATED: readonly PaymentState[] = ['QUOTED', 'PAYOUT_INSTRUCTED'];

export async function applyTransition(tx: pg.PoolClient, req: TransitionRequest): Promise<PaymentView> {
  const cur = await tx.query<Row>(`SELECT ${COLS} FROM payment WHERE id=$1 FOR UPDATE`, [req.paymentId]);
  const row = cur.rows[0];
  if (!row) throw new PaymentNotFoundError(req.paymentId);
  const before = view(row);
  if (req.expectedVersion !== undefined && req.expectedVersion !== before.version) throw new VersionConflictError(before.id, req.expectedVersion, before.version);
  assertTransition(before.state, req.to, { heldFrom: before.heldFrom, fundsReceived: before.fundsReceived });
  let policyVersion: string | null = null;
  if (GATED.includes(req.to)) {
    policyVersion = (await policyGate(tx, { ...before, amount: money(BigInt(before.amount.amount), before.amount.currency) }, req.now ?? new Date())).policyVersion;
  }
  const upd = await tx.query<Row>(
    `UPDATE payment SET state=$2, approver_id = CASE WHEN $4::uuid IS NOT NULL THEN NULL ELSE COALESCE($3, approver_id) END, quote_id = COALESCE($4, quote_id) WHERE id=$1 RETURNING ${COLS}`,
    [req.paymentId, req.to, req.approverId ?? null, req.quoteId ?? null]);
  const after = view(upd.rows[0]!);
  await appendAudit(tx, {
    actorId: req.actor.id, actorRole: req.actor.role, action: 'payment.transition', entityType: 'payment', entityId: after.id,
    payload: { from: before.state, to: after.state, version: after.version, reason: req.reason ?? null, policyVersion },
  });
  await enqueue(tx, 'payment.state_changed', { paymentId: after.id, from: before.state, to: after.state, version: after.version }, `payment:${after.id}:v${after.version}`);
  return after;
}

/** Which roles may request each move. Business users never drive the money-movement states. */
export function rolesAllowedFor(from: PaymentState, to: PaymentState): Array<Principal['roles'][number]> {
  if (to === 'SUBMITTED' && from === 'DRAFT') return ['business_maker'];
  if (to === 'APPROVED') return []; // only via approvePayment
  if (to === 'REJECTED') return from === 'ON_HOLD' ? ['compliance_officer'] : ['business_approver', 'compliance_officer'];
  if (to === 'ON_HOLD' || from === 'ON_HOLD') return ['compliance_officer'];
  return ['mnada_operations', 'partner_operator'];
}

export async function transitionPaymentAs(db: Db, principal: Principal, req: Omit<TransitionRequest, 'actor' | 'approverId'>): Promise<IdempotentResult<PaymentView>> {
  const scope = scopeFor(principal);
  const current = await getPaymentAs(db, principal, req.paymentId);
  const allowed = rolesAllowedFor(current.state, req.to);
  const role = principal.roles.find((r) => allowed.includes(r));
  if (!role) throw new AuthError(403, `no role of yours may move a payment ${current.state} -> ${req.to}`);
  if (role === 'business_maker' && current.makerId !== principal.userId) throw new AuthError(403, 'only the maker may submit this payment');
  return transitionPayment(db, { ...req, actor: { id: principal.userId, role } }, scope);
}

/** Maker-checker: a second, authorised person approves, within their own limit. The maker can never approve their own payment. */
export async function approvePayment(db: Db, principal: Principal, req: { paymentId: string; idempotencyKey: string; now?: Date }): Promise<IdempotentResult<PaymentView>> {
  requireRole(principal, 'business_approver');
  const scope = scopeFor(principal);
  const actor = { id: principal.userId, role: 'business_approver' };
  return idempotent(db, `payment.approve:${req.paymentId}`, req.idempotencyKey, { approver: actor.id }, async (tx) => {
    const cur = await tx.query<Row>(`SELECT ${COLS} FROM payment WHERE id=$1`, [req.paymentId]);
    if (!cur.rows[0]) throw new PaymentNotFoundError(req.paymentId); // also what another tenant's payment looks like
    const p = view(cur.rows[0]);
    if (p.makerId === actor.id) throw new MakerCheckerError('the maker cannot approve their own payment');
    withinLimit(await memberLimit(tx, actor.id, p.organisationId, 'business_approver', p.amount.currency), money(BigInt(p.amount.amount), p.amount.currency), 'approver');
    return applyTransition(tx, { paymentId: p.id, to: 'APPROVED', actor, idempotencyKey: req.idempotencyKey, approverId: actor.id, ...(req.now ? { now: req.now } : {}) });
  }, scope);
}

export async function getPayment(db: Pick<Db, 'query'>, id: string): Promise<PaymentView> {
  const r = await db.query<Row>(`SELECT ${COLS} FROM payment WHERE id=$1`, [id]);
  if (!r.rows[0]) throw new PaymentNotFoundError(id);
  return view(r.rows[0]);
}

/** Tenant-scoped read: another organisation's payment is indistinguishable from one that does not exist. */
export async function getPaymentAs(db: Db, principal: Principal, id: string): Promise<PaymentView> {
  return withTransaction(db, (tx) => getPayment(tx, id), scopeFor(principal));
}

/**
 * Records that money arrived at the source partner, in whatever amount. This is a fact about the world, not a
 * state change: the caller decides what the payment does next (FUNDED, hold, or refund). Recorded once.
 */
export async function recordFundsReceived(tx: pg.PoolClient, paymentId: string, amount: bigint, at: Date): Promise<void> {
  const r = await tx.query('UPDATE payment SET funds_received_at = $2, received_amount = $3 WHERE id = $1 AND funds_received_at IS NULL', [paymentId, at, amount.toString()]);
  if (r.rowCount === 0) {
    const cur = await tx.query<{ received_amount: string | null }>('SELECT received_amount FROM payment WHERE id=$1', [paymentId]);
    if (!cur.rows[0]) throw new PaymentNotFoundError(paymentId);
    if (cur.rows[0].received_amount !== amount.toString()) throw new Error(`payment ${paymentId} already has different funds recorded`);
  }
}
