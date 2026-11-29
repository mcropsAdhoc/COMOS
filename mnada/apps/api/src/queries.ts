import { type CurrencyCode, formatDecimal, money } from '@mnada/shared';
import type { Principal } from './auth.js';
import { requireRole, scopeFor } from './authz.js';
import { type Db, withTransaction } from './db.js';
import { getPaymentAs } from './payments.js';

// ---------------------------------------------------------------- keyset cursors
// The cursor carries the database's own timestamp text, so microseconds survive the round trip.
export const encodeCursor = (t: string, id: string): string => Buffer.from(JSON.stringify({ t, id })).toString('base64url');
export function decodeCursor(c: string | undefined): { t: string; id: string } | null {
  if (!c) return null;
  try {
    const v = JSON.parse(Buffer.from(c, 'base64url').toString('utf8')) as { t?: unknown; id?: unknown };
    if (typeof v.t !== 'string' || typeof v.id !== 'string' || !/^[0-9a-f-]{36}$/.test(v.id) || Number.isNaN(Date.parse(v.t))) throw new Error();
    return { t: v.t, id: v.id };
  } catch { throw Object.assign(new Error('invalid cursor'), { statusCode: 400 }); }
}

const PAYMENT_STATES = ['DRAFT', 'SUBMITTED', 'SCREENING', 'QUOTED', 'APPROVED', 'AWAITING_FUNDS', 'FUNDED', 'RESERVED', 'PAYOUT_INSTRUCTED', 'PAID', 'RECONCILED', 'ON_HOLD', 'REJECTED', 'EXPIRED', 'PAYOUT_UNKNOWN', 'PAYOUT_FAILED', 'REFUND_PENDING', 'REFUNDED'];
export const isState = (s: string) => PAYMENT_STATES.includes(s);

export interface PaymentRow {
  paymentId: string; state: string; amount: { amount: string; currency: string }; fee: string | null;
  destination: { amount: string; currency: string } | null; beneficiaryName: string | null; createdAt: string; paidAt: string | null; organisationId?: string; organisationName?: string;
}
type PRow = { id: string; state: string; amount: string; currency: string; fee_amount: string | null; dest_amount: string | null; dest_currency: string | null; bname: string | null; created_text: string; paid_at: Date | null; organisation_id: string; legal_name: string };
const prow = (r: PRow, withOrg: boolean): PaymentRow => ({
  paymentId: r.id, state: r.state, amount: { amount: r.amount, currency: r.currency.trim() }, fee: r.fee_amount,
  destination: r.dest_amount === null ? null : { amount: r.dest_amount, currency: (r.dest_currency ?? '').trim() },
  beneficiaryName: r.bname, createdAt: new Date(r.created_text).toISOString(), paidAt: r.paid_at ? r.paid_at.toISOString() : null,
  ...(withOrg ? { organisationId: r.organisation_id, organisationName: r.legal_name } : {}),
});
const PSELECT = `SELECT p.id, p.state, p.amount::text, p.currency, q.fee_amount::text, q.dest_amount::text, q.dest_currency, b.name AS bname, p.created_at::text AS created_text, p.paid_at, p.organisation_id, o.legal_name
  FROM payment p LEFT JOIN quote q ON q.id = p.quote_id LEFT JOIN beneficiary b ON b.id = p.beneficiary_id JOIN organisation o ON o.id = p.organisation_id`;

export interface Page<T> { items: T[]; nextCursor: string | null }

/** Payments visible to the caller (their own organisation for a business user; everyone's for staff). */
export async function listPayments(db: Db, p: Principal, o: { states?: string[]; limit?: number; cursor?: string; from?: Date; to?: Date; staff?: boolean }): Promise<Page<PaymentRow>> {
  if (o.staff) requireRole(p, 'mnada_operations', 'compliance_officer', 'partner_operator', 'administrator');
  const limit = Math.min(Math.max(o.limit ?? 50, 1), 200); const after = decodeCursor(o.cursor);
  const states = (o.states ?? []).filter(isState);
  const rows = await withTransaction(db, async (tx) => (await tx.query<PRow>(
    `${PSELECT} WHERE ($1::text[] IS NULL OR p.state = ANY($1)) AND ($2::timestamptz IS NULL OR p.created_at >= $2) AND ($3::timestamptz IS NULL OR p.created_at < $3)
       AND ($4::timestamptz IS NULL OR (p.created_at, p.id) < ($4, $5::uuid)) ORDER BY p.created_at DESC, p.id DESC LIMIT $6`,
    [states.length ? states : null, o.from ?? null, o.to ?? null, after?.t ?? null, after?.id ?? null, limit + 1])).rows, o.staff ? { kind: 'staff' } : scopeFor(p));
  const last = rows.length > limit ? rows[limit - 1]! : null;
  return { items: rows.slice(0, limit).map((r) => prow(r, !!o.staff)), nextCursor: last ? encodeCursor(last.created_text, last.id) : null };
}

export async function countsByState(db: Db): Promise<Record<string, number>> {
  const r = await db.query<{ state: string; n: number }>('SELECT state, count(*)::int AS n FROM payment GROUP BY state');
  return Object.fromEntries(r.rows.map((x) => [x.state, x.n]));
}

// ---------------------------------------------------------------- timeline
export interface TimelineEvent { at: string; label: 'created' | 'state' | 'other'; from: string | null; to: string | null; by?: string | null; reason?: string | null }
type ERow = { occurred_at: Date; action: string; actor_role: string | null; frm: string | null; to_state: string | null; reason: string | null };
/**
 * A payment's history. Visibility is checked under the caller's own scope first, so another organisation's payment looks
 * like it does not exist. Customers see states and times only; staff also see who acted (by role) and why.
 */
export async function paymentTimeline(db: Db, p: Principal, paymentId: string, staff = false): Promise<TimelineEvent[]> {
  if (staff) requireRole(p, 'mnada_operations', 'compliance_officer', 'partner_operator', 'administrator');
  await getPaymentAs(db, p, paymentId);
  const rows = await withTransaction(db, async (tx) => (await tx.query<ERow>(
    `SELECT occurred_at, action, actor_role, payload->>'from' AS frm, payload->>'to' AS to_state, payload->>'reason' AS reason
       FROM audit_event WHERE entity_type='payment' AND entity_id=$1 AND action IN ('payment.created','payment.transition') ORDER BY seq`, [paymentId])).rows, { kind: 'staff' });
  return rows.map((r) => ({
    at: r.occurred_at.toISOString(), label: r.action === 'payment.created' ? 'created' as const : 'state' as const,
    from: r.frm, to: r.action === 'payment.created' ? 'DRAFT' : r.to_state, ...(staff ? { by: r.actor_role, reason: r.reason } : {}),
  }));
}

// ---------------------------------------------------------------- beneficiaries (never their account details)
export async function listBeneficiaries(db: Db, p: Principal): Promise<Array<{ id: string; name: string; country: string; payoutMethod: string; screeningStatus: string }>> {
  return withTransaction(db, async (tx) => (await tx.query<{ id: string; name: string; country: string; payout_method: string; screening_status: string }>(
    'SELECT id, name, country, payout_method, screening_status FROM beneficiary ORDER BY created_at DESC LIMIT 200')).rows.map((r) => ({ id: r.id, name: r.name, country: r.country.trim(), payoutMethod: r.payout_method, screeningStatus: r.screening_status })), scopeFor(p));
}

// ---------------------------------------------------------------- staff views
export async function paymentDetailForStaff(db: Db, p: Principal, id: string) {
  requireRole(p, 'mnada_operations', 'compliance_officer', 'partner_operator', 'administrator');
  const payment = await getPaymentAs(db, p, id);
  return withTransaction(db, async (tx) => {
    const transfers = (await tx.query('SELECT kind, adapter_key, state, amount::text, currency, settled_amount::text, external_ref, attempts FROM rail_transfer WHERE payment_id=$1 ORDER BY created_at', [id])).rows;
    const quote = (await tx.query('SELECT source_amount::text, source_currency, fee_amount::text, fee_bps, net_amount::text, dest_amount::text, dest_currency, rate_text, rate_source, expires_at, source_partner, dest_partner, policy_version FROM quote WHERE payment_id=$1 ORDER BY created_at DESC LIMIT 1', [id])).rows[0] ?? null;
    const exceptions = (await tx.query('SELECT id, kind, details, created_at, resolved_at FROM ops_exception WHERE payment_id=$1 ORDER BY created_at', [id])).rows;
    const org = (await tx.query('SELECT id, legal_name, country, kyb_status, screening_status, risk_tier FROM organisation WHERE id=$1', [payment.organisationId])).rows[0];
    const ben = payment.beneficiaryId ? (await tx.query('SELECT name, country, payout_method, screening_status FROM beneficiary WHERE id=$1', [payment.beneficiaryId])).rows[0] ?? null : null;
    return { payment, quote, transfers, exceptions, organisation: org, beneficiary: ben };
  }, { kind: 'staff' });
}

export async function listOrganisations(db: Db, p: Principal) {
  requireRole(p, 'mnada_operations', 'compliance_officer', 'administrator');
  return withTransaction(db, async (tx) => (await tx.query('SELECT id, legal_name, country, registration_number, kyb_status, screening_status, risk_tier, created_at FROM organisation ORDER BY created_at DESC LIMIT 200')).rows
    .map((r) => ({ id: r.id, legalName: r.legal_name, country: String(r.country).trim(), registrationNumber: r.registration_number, kybStatus: r.kyb_status, screeningStatus: r.screening_status, riskTier: r.risk_tier, createdAt: r.created_at })), { kind: 'staff' });
}

export async function listMemberships(db: Db, p: Principal, organisationId: string) {
  requireRole(p, 'mnada_operations', 'compliance_officer', 'administrator');
  return withTransaction(db, async (tx) => (await tx.query<{ user_id: string; role: string; limits: Array<{ currency: string; amount: string }> | null }>(
    `SELECT m.user_id, m.role, (SELECT json_agg(json_build_object('currency', l.currency, 'amount', l.amount::text) ORDER BY l.currency) FROM membership_limit l WHERE l.membership_id = m.id) AS limits
       FROM membership m WHERE m.organisation_id=$1 ORDER BY m.created_at`, [organisationId])).rows.map((r) => ({ userId: r.user_id, role: r.role, limits: r.limits ?? [] })), { kind: 'staff' });
}

export async function listBatches(db: Db, p: Principal) {
  requireRole(p, 'mnada_operations', 'compliance_officer', 'partner_operator', 'administrator');
  return withTransaction(db, async (tx) => (await tx.query(
    `SELECT b.id, b.partner_a, b.partner_b, b.currency_a, b.currency_b, b.state, b.gross_a_to_b::text, b.gross_b_to_a::text, b.offset_amount::text, b.residual_amount::text, b.offset_bps, b.creditor, b.item_count, b.created_at,
            t.rail, t.amount::text AS transfer_amount, t.estimated_debit::text, t.debited_amount::text, t.state AS transfer_state
       FROM netting_batch b LEFT JOIN settlement_transfer t ON t.batch_id = b.id ORDER BY b.created_at DESC LIMIT 100`)).rows
    .map((r) => ({ id: r.id, partnerA: r.partner_a, partnerB: r.partner_b, currencyA: String(r.currency_a).trim(), currencyB: String(r.currency_b).trim(), state: r.state, grossAtoB: r.gross_a_to_b, grossBtoA: r.gross_b_to_a,
      offset: r.offset_amount, residual: r.residual_amount, offsetBps: r.offset_bps, creditor: r.creditor, itemCount: r.item_count, createdAt: r.created_at,
      transfer: r.rail ? { rail: r.rail, amount: r.transfer_amount, estimatedDebit: r.estimated_debit, debited: r.debited_amount, state: r.transfer_state } : null })), { kind: 'staff' });
}

/** Things waiting for a second administrator. Details of partner accounts stay encrypted and are never listed. */
export async function pendingConfirmations(db: Db, p: Principal) {
  requireRole(p, 'administrator');
  return withTransaction(db, async (tx) => ({
    approvals: (await tx.query("SELECT id, country, rail, reference, valid_from, valid_to, entered_by FROM approval WHERE confirmed_by IS NULL AND revoked_at IS NULL ORDER BY created_at")).rows,
    fees: (await tx.query('SELECT id, source_country, destination_country, bps, valid_from, entered_by FROM fee_schedule WHERE confirmed_by IS NULL ORDER BY created_at')).rows,
    partnerAccounts: (await tx.query('SELECT id, adapter_key, currency, entered_by FROM partner_account WHERE confirmed_by IS NULL ORDER BY created_at')).rows,
    stablecoinSettings: (await tx.query('SELECT id, max_depeg_bps, confirm_seconds, valid_from, reason, entered_by FROM stablecoin_setting WHERE confirmed_by IS NULL ORDER BY created_at')).rows,
    providerApprovals: (await tx.query('SELECT id, adapter_key, debtor_currency, creditor_currency, valid_from, valid_to, entered_by FROM liquidity_provider_approval WHERE confirmed_by IS NULL AND revoked_at IS NULL ORDER BY created_at')).rows,
    evidence: (await tx.query('SELECT id, kind, scope, reference, signer, entered_by FROM readiness_evidence WHERE confirmed_by IS NULL ORDER BY created_at')).rows,
    attemptClosures: (await tx.query('SELECT c.id, t.batch_id, c.evidence, c.entered_by FROM attempt_closure c JOIN settlement_attempt a ON a.id = c.attempt_id JOIN settlement_transfer t ON t.id = a.transfer_id WHERE c.outcome IS NULL ORDER BY c.created_at')).rows,
  }), { kind: 'staff' });
}

export async function opsSummary(db: Db, p: Principal) {
  requireRole(p, 'mnada_operations', 'compliance_officer', 'partner_operator', 'administrator');
  return withTransaction(db, async (tx) => ({
    payments: Object.fromEntries((await tx.query<{ state: string; n: number }>('SELECT state, count(*)::int AS n FROM payment GROUP BY state')).rows.map((r) => [r.state, r.n])),
    openExceptions: (await tx.query<{ kind: string; n: number }>('SELECT kind, count(*)::int AS n FROM ops_exception WHERE resolved_at IS NULL GROUP BY kind ORDER BY n DESC')).rows,
    batches: Object.fromEntries((await tx.query<{ state: string; n: number }>('SELECT state, count(*)::int AS n FROM netting_batch GROUP BY state')).rows.map((r) => [r.state, r.n])),
  }), { kind: 'staff' });
}

// ---------------------------------------------------------------- CSV statements
/** A cell that a spreadsheet would run as a formula is neutralised with a leading apostrophe (CSV injection). */
export function csvCell(v: string | number | null | undefined): string {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const major = (amount: string, currency: string) => formatDecimal(money(BigInt(amount), currency as CurrencyCode));

export const STATEMENT_HEADER = ['payment_id', 'created_at', 'paid_at', 'status', 'beneficiary', 'amount_paid', 'amount_paid_currency', 'fee', 'amount_received', 'amount_received_currency', 'rate', 'amount_paid_minor_units', 'fee_minor_units', 'amount_received_minor_units'];

/** The customer's statement as CSV. Money is exact decimal text derived from integer minor units, never a float. */
export async function statementCsv(db: Db, p: Principal, o: { from?: Date; to?: Date }): Promise<string> {
  const out: string[] = [STATEMENT_HEADER.join(',')];
  let cursor: string | undefined;
  do {
    const page = await listPayments(db, p, { limit: 200, ...(cursor ? { cursor } : {}), ...(o.from ? { from: o.from } : {}), ...(o.to ? { to: o.to } : {}) });
    const rates = await withTransaction(db, async (tx) => (await tx.query<{ pid: string; rate_text: string }>('SELECT p.id AS pid, q.rate_text FROM payment p JOIN quote q ON q.id = p.quote_id WHERE p.id = ANY($1)', [page.items.map((i) => i.paymentId)])).rows, scopeFor(p));
    const rate = new Map(rates.map((r) => [r.pid, r.rate_text]));
    for (const i of page.items) {
      out.push([
        csvCell(i.paymentId), csvCell(i.createdAt), csvCell(i.paidAt), csvCell(i.state), csvCell(i.beneficiaryName),
        major(i.amount.amount, i.amount.currency), csvCell(i.amount.currency), i.fee === null ? '' : major(i.fee, i.amount.currency),
        i.destination ? major(i.destination.amount, i.destination.currency) : '', csvCell(i.destination?.currency), csvCell(rate.get(i.paymentId)),
        i.amount.amount, i.fee ?? '', i.destination?.amount ?? '',
      ].join(','));
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return `${out.join('\r\n')}\r\n`;
}
