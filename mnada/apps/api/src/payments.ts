import { assertTransition, isPaymentState, type PaymentState } from '@mnada/domain';
import { type CurrencyCode, type Money, money, toJson, type MoneyJson } from '@mnada/shared';
import type pg from 'pg';
import { appendAudit } from './audit.js';
import { type Db } from './db.js';
import { idempotent, type IdempotentResult } from './idempotency.js';
import { enqueue } from './outbox.js';

export interface Actor { id: string; role: string }

export interface PaymentView {
  id: string;
  organisationRef: string;
  amount: MoneyJson;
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

type Row = { id: string; organisation_ref: string; amount: string; currency: CurrencyCode; state: string; held_from: string | null; version: number };
const view = (r: Row): PaymentView => {
  if (!isPaymentState(r.state)) throw new Error(`corrupt state ${r.state}`);
  return {
    id: r.id, organisationRef: r.organisation_ref, amount: toJson(money(BigInt(r.amount), r.currency)), state: r.state,
    heldFrom: r.held_from && isPaymentState(r.held_from) ? r.held_from : null, version: r.version,
  };
};

export interface CreatePaymentRequest { organisationRef: string; amount: Money; idempotencyKey: string; actor: Actor }

/** Creates a DRAFT payment. Replaying the same key returns the same payment and creates nothing new. */
export async function createPayment(db: Db, req: CreatePaymentRequest): Promise<IdempotentResult<PaymentView>> {
  return idempotent(db, `payment.create:${req.organisationRef}`, req.idempotencyKey,
    { organisationRef: req.organisationRef, amount: toJson(req.amount) },
    async (tx) => {
      const r = await tx.query<Row>(
        `INSERT INTO payment (organisation_ref, amount, currency, idempotency_key) VALUES ($1,$2,$3,$4)
         RETURNING id, organisation_ref, amount, currency, state, held_from, version`,
        [req.organisationRef, req.amount.amount.toString(), req.amount.currency, req.idempotencyKey]);
      const p = view(r.rows[0]!);
      await appendAudit(tx, { actorId: req.actor.id, actorRole: req.actor.role, action: 'payment.created', entityType: 'payment', entityId: p.id, payload: { state: p.state, amount: p.amount } });
      await enqueue(tx, 'payment.state_changed', { paymentId: p.id, from: null, to: p.state, version: p.version }, `payment:${p.id}:v${p.version}`);
      return p;
    });
}

export interface TransitionRequest {
  paymentId: string;
  to: PaymentState;
  actor: Actor;
  idempotencyKey: string;
  /** Optimistic concurrency: fail if the payment has moved on since the caller read it. */
  expectedVersion?: number;
  reason?: string;
}

/**
 * The only way a payment changes state. Under a row lock it checks the machine, updates the row
 * (the database trigger re-checks), writes an audit event, and enqueues an outbox message, atomically.
 */
export async function transitionPayment(db: Db, req: TransitionRequest): Promise<IdempotentResult<PaymentView>> {
  return idempotent(db, `payment.transition:${req.paymentId}`, req.idempotencyKey,
    { to: req.to, expectedVersion: req.expectedVersion, reason: req.reason },
    (tx) => applyTransition(tx, req));
}

async function applyTransition(tx: pg.PoolClient, req: TransitionRequest): Promise<PaymentView> {
  const cur = await tx.query<Row>('SELECT id, organisation_ref, amount, currency, state, held_from, version FROM payment WHERE id=$1 FOR UPDATE', [req.paymentId]);
  const row = cur.rows[0];
  if (!row) throw new PaymentNotFoundError(req.paymentId);
  const before = view(row);
  if (req.expectedVersion !== undefined && req.expectedVersion !== before.version) throw new VersionConflictError(before.id, req.expectedVersion, before.version);
  assertTransition(before.state, req.to, { heldFrom: before.heldFrom });
  const upd = await tx.query<Row>(
    'UPDATE payment SET state=$2 WHERE id=$1 RETURNING id, organisation_ref, amount, currency, state, held_from, version', [req.paymentId, req.to]);
  const after = view(upd.rows[0]!);
  await appendAudit(tx, {
    actorId: req.actor.id, actorRole: req.actor.role, action: 'payment.transition', entityType: 'payment', entityId: after.id,
    payload: { from: before.state, to: after.state, version: after.version, reason: req.reason ?? null },
  });
  await enqueue(tx, 'payment.state_changed', { paymentId: after.id, from: before.state, to: after.state, version: after.version }, `payment:${after.id}:v${after.version}`);
  return after;
}

export async function getPayment(db: Pick<Db, 'query'>, id: string): Promise<PaymentView> {
  const r = await db.query<Row>('SELECT id, organisation_ref, amount, currency, state, held_from, version FROM payment WHERE id=$1', [id]);
  if (!r.rows[0]) throw new PaymentNotFoundError(id);
  return view(r.rows[0]);
}
