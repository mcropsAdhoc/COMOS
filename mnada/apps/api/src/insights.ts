import { adviseLiquidity, DEFAULT_MONITORING, inAuditSample, measureQuality, explainPayment, forecastFlows, type Explanation, type MonitoringConfig, MONITORING_VERSION, type PastPayment, polish, scoreMonitoring, triageExceptions, type AdvisoryModel, NoModel } from '@mnada/insights';
import { formatDecimal, money, type CurrencyCode } from '@mnada/shared';
import { appendAudit } from './audit.js';
import type { Principal } from './auth.js';
import { requireRole } from './authz.js';
import { type Db, withTransaction } from './db.js';
import { getPaymentAs } from './payments.js';

/**
 * Everything in this file is ADVISORY (plan §9). It reads payments, quotes, exceptions and the books, and it writes only three things: an `insight` row,
 * a `monitoring_review` exception for a person to look at, and an audit event. It never changes a payment, approves, releases, holds, pays or posts to the
 * ledger, and `insights.guard.test.ts` fails the build if this file or the package ever imports anything that could.
 */

// ---------------------------------------------------------------- monitoring
export interface MonitorResult { scored: number; flagged: number }
/** Scores payments created in the last `windowHours` that have not been scored by this model version. Safe to run repeatedly. */
export async function monitorPayments(db: Db, opts: { windowHours?: number; cfg?: MonitoringConfig; now?: Date; sampleBps?: number } = {}): Promise<MonitorResult> {
  const cfg = opts.cfg ?? DEFAULT_MONITORING; const now = opts.now ?? new Date(); let scored = 0, flagged = 0;
  const todo = (await db.query<{ id: string; organisation_id: string; amount: string; currency: string; created_at: Date; beneficiary_id: string | null; maker_id: string; ben_created: Date | null; invoice_reference: string | null; invoice_amount: string | null }>(
    `SELECT p.id, p.organisation_id, p.amount::text, p.currency, p.created_at, p.beneficiary_id, p.maker_id, b.created_at AS ben_created, p.invoice_reference, p.invoice_amount::text
       FROM payment p LEFT JOIN beneficiary b ON b.id = p.beneficiary_id
      WHERE p.state <> 'DRAFT' AND p.created_at > $1 AND NOT EXISTS (SELECT 1 FROM insight i WHERE i.kind='monitoring' AND i.subject_type='payment' AND i.subject_id = p.id::text AND i.model_version = $2)
      ORDER BY p.created_at LIMIT 500`, [new Date(now.getTime() - (opts.windowHours ?? 24) * 3_600_000), MONITORING_VERSION])).rows;
  for (const p of todo) {
    const past = (await db.query<{ amount: string; created_at: Date; beneficiary_id: string | null; invoice_reference: string | null; state: string }>(
      `SELECT amount::text, created_at, beneficiary_id, invoice_reference, state FROM payment WHERE organisation_id=$1 AND currency=$2 AND id <> $3 AND state <> 'DRAFT' AND created_at < $4 AND created_at > $4 - interval '180 days' ORDER BY created_at DESC LIMIT 500`,
      [p.organisation_id, p.currency, p.id, p.created_at])).rows.map((r): PastPayment => ({ amount: BigInt(r.amount), createdAt: r.created_at, beneficiaryId: r.beneficiary_id ?? '', invoiceReference: r.invoice_reference, active: !['REJECTED', 'EXPIRED', 'REFUNDED', 'REFUND_PENDING'].includes(r.state) }));
    const lim = (await db.query<{ amount: string }>('SELECT l.amount::text FROM membership_limit l JOIN membership m ON m.id = l.membership_id WHERE m.user_id = $1 AND m.organisation_id = $2 AND l.currency = $3', [p.maker_id, p.organisation_id, p.currency])).rows[0];
    const r = scoreMonitoring({ amount: BigInt(p.amount), createdAt: p.created_at, beneficiaryId: p.beneficiary_id ?? '', beneficiaryFirstSeenAt: p.ben_created, invoiceReference: p.invoice_reference, invoiceAmount: p.invoice_amount ? BigInt(p.invoice_amount) : null }, past, lim ? BigInt(lim.amount) : null, cfg);
    await withTransaction(db, async (tx) => {
      const ins = await tx.query('INSERT INTO insight (kind, subject_type, subject_id, score, band, reasons, inputs, model_version) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING', ['monitoring', 'payment', p.id, r.score, r.band, JSON.stringify(r.signals), JSON.stringify(r.inputs), r.modelVersion]);
      if (!ins.rowCount) return;
      if (r.band === 'review') {
        // A review flag is an item in the queue for a person. It does not hold, block or release the payment.
        await tx.query('INSERT INTO ops_exception (kind, payment_id, details, dedupe_key) VALUES ($1,$2,$3,$4) ON CONFLICT (dedupe_key) DO NOTHING',
          ['monitoring_review', p.id, JSON.stringify({ score: r.score, signals: r.signals.map((s) => ({ rule: s.rule, detail: s.detail })), model: r.modelVersion, note: 'advisory: the payment is not held; a person decides' }), `monitoring:${p.id}:${r.modelVersion}`]);
        await appendAudit(tx, { actorId: 'system', actorRole: null, action: 'insight.monitoring_flag', entityType: 'payment', entityId: p.id, payload: { score: r.score, rules: r.signals.map((s) => s.rule) } });
        flagged++;
      } else if (inAuditSample(p.id, opts.sampleBps ?? 0)) {
        // A small random share of payments that were NOT flagged is queued for a quick look, so a reviewer's verdicts can show what is being missed.
        await tx.query('INSERT INTO ops_exception (kind, payment_id, details, dedupe_key) VALUES ($1,$2,$3,$4) ON CONFLICT (dedupe_key) DO NOTHING',
          ['monitoring_sample', p.id, JSON.stringify({ score: r.score, note: 'audit sample: not flagged; a quick look to measure what the flags miss. Advisory: nothing is held.' }), `monitoring-sample:${p.id}:${r.modelVersion}`]);
      }
      scored++;
    }, { kind: 'staff' });
  }
  return { scored, flagged };
}

export async function monitoringFor(db: Db, p: Principal, paymentId: string) {
  requireRole(p, 'mnada_operations', 'compliance_officer', 'administrator');
  const r = (await db.query('SELECT score, band, reasons, inputs, model_version, created_at FROM insight WHERE kind=$1 AND subject_type=$2 AND subject_id=$3 ORDER BY id DESC LIMIT 1', ['monitoring', 'payment', paymentId])).rows[0];
  return r ? { score: r.score, band: r.band, signals: r.reasons, inputs: r.inputs, modelVersion: r.model_version, at: r.created_at, advisory: true } : null;
}

/** A reviewer says whether a flag (or an audit-sample payment) was useful. Append-only. This is the only thing the loop writes, and it changes nothing about the payment. */
export async function recordFeedback(db: Db, p: Principal, paymentId: string, verdict: 'useful' | 'not_useful', note: string) {
  requireRole(p, 'mnada_operations', 'compliance_officer');
  return withTransaction(db, async (tx) => {
    const ins = (await tx.query<{ id: string; band: string }>("SELECT id::text, band FROM insight WHERE kind='monitoring' AND subject_type='payment' AND subject_id=$1 ORDER BY id DESC LIMIT 1", [paymentId])).rows[0];
    if (!ins) throw Object.assign(new Error('this payment has no monitoring record to comment on'), { statusCode: 404 });
    // a payment is "sampled" when it was queued as an audit sample, not flagged
    const sampled = ins.band === 'none';
    const r = await tx.query<{ id: string }>('INSERT INTO insight_feedback (insight_id, verdict, note, reviewer, sampled) VALUES ($1,$2,$3,$4,$5) RETURNING id', [ins.id, verdict, note, p.userId, sampled]);
    await appendAudit(tx, { actorId: p.userId, actorRole: p.roles[0] ?? null, action: 'insight.feedback', entityType: 'payment', entityId: paymentId, payload: { verdict, sampled } });
    return { id: r.rows[0]!.id, verdict, sampled };
  }, { kind: 'staff' });
}

/** How good the flags have been: precision from flagged payments that were reviewed, an estimate of misses from the audit sample, and a SUGGESTED threshold. */
export async function qualityReport(db: Db, p: Principal, reviewAt = DEFAULT_MONITORING.reviewAt) {
  requireRole(p, 'mnada_operations', 'compliance_officer', 'administrator');
  const rows = (await db.query<{ score: number; reasons: Array<{ rule: string }>; verdict: 'useful' | 'not_useful'; sampled: boolean }>(
    `SELECT i.score, i.reasons, f.verdict, f.sampled FROM insight i JOIN LATERAL (SELECT verdict, sampled FROM insight_feedback WHERE insight_id = i.id ORDER BY id DESC LIMIT 1) f ON true WHERE i.kind='monitoring'`)).rows;
  const q = measureQuality(rows.map((r) => ({ score: r.score, rules: r.reasons.map((x) => x.rule), verdict: r.verdict, sampled: r.sampled })), reviewAt);
  const pending = (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM ops_exception WHERE resolved_at IS NULL AND kind IN ('monitoring_review','monitoring_sample')")).rows[0]!.n;
  return { advisory: true, reviewAt, pendingReviews: pending, ...q };
}

// ---------------------------------------------------------------- plain-language explanation
/** 10000000 -> 10,000,000 and 343792.50 -> 343,792.50: amounts people read must be readable. */
const grouped = (m: ReturnType<typeof money>): string => { const [w = '0', f] = formatDecimal(m).split('.'); return w.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (f ? `.${f}` : ''); };
export interface ExplainView extends Explanation { rewrittenBy: string; headlineText: string; advisory: true }
/** On demand and deterministic. Customers get plain words only; staff also see the step a hold came from. A model may rephrase the words, never change the facts. */
export async function explainForPayment(db: Db, p: Principal, paymentId: string, model: AdvisoryModel = new NoModel(), now = new Date()): Promise<ExplainView> {
  const pay = await getPaymentAs(db, p, paymentId);                                   // tenant-scoped: a business sees only its own
  const staff = p.roles.some((r) => !['business_maker', 'business_approver'].includes(r));
  const meta = await withTransaction(db, async (tx) => {
    const q = pay.quoteId ? (await tx.query<{ fee_amount: string; dest_amount: string; dest_currency: string; source_currency: string; fee_bps: number }>('SELECT fee_amount::text, dest_amount::text, dest_currency, source_currency, fee_bps FROM quote WHERE id=$1', [pay.quoteId])).rows[0] : undefined;
    const row = (await tx.query<{ held_from: string | null; created_at: Date; updated_at: Date }>('SELECT held_from, created_at, updated_at FROM payment WHERE id=$1', [paymentId])).rows[0]!;
    return { q, row };
  }, { kind: 'staff' });
  const cur = pay.amount.currency as CurrencyCode;
  const e = explainPayment({
    state: pay.state, heldFrom: meta.row.held_from, amount: grouped(money(BigInt(pay.amount.amount), cur)), currency: cur,
    ...(meta.q ? { destAmount: grouped(money(BigInt(meta.q.dest_amount), meta.q.dest_currency.trim() as CurrencyCode)), destCurrency: meta.q.dest_currency.trim(), feeText: `${grouped(money(BigInt(meta.q.fee_amount), meta.q.source_currency.trim() as CurrencyCode))} ${meta.q.source_currency.trim()} (${(meta.q.fee_bps / 100).toFixed(2)}%)` } : {}),
    createdAt: meta.row.created_at, lastChangeAt: meta.row.updated_at, now, audience: staff ? 'staff' : 'customer',
  });
  const polished = await polish(model, 'explain', `${e.headline} ${e.whatHappensNext}`);
  return { ...e, headlineText: polished.text, rewrittenBy: polished.by, advisory: true };
}

// ---------------------------------------------------------------- exception triage
export async function triageQueue(db: Db, p: Principal, now = new Date()) {
  requireRole(p, 'mnada_operations', 'compliance_officer', 'partner_operator', 'administrator');
  const open = (await db.query<{ id: string; kind: string; details: Record<string, unknown>; created_at: Date; payment_id: string | null }>("SELECT id, kind, details, created_at, payment_id FROM ops_exception WHERE resolved_at IS NULL ORDER BY created_at LIMIT 200")).rows;
  const past = (await db.query<{ id: string; kind: string; details: Record<string, unknown>; resolution: string }>("SELECT id, kind, details, resolution FROM ops_exception WHERE resolved_at IS NOT NULL ORDER BY resolved_at DESC LIMIT 500")).rows;
  return triageExceptions(open.map((o) => ({ id: o.id, kind: o.kind, details: o.details, createdAt: o.created_at, paymentId: o.payment_id })), past, now).map((t) => ({ ...t, advisory: true }));
}

// ---------------------------------------------------------------- flow forecast and liquidity advice
export async function forecastQueue(db: Db, p: Principal, now = new Date()) {
  requireRole(p, 'mnada_operations', 'partner_operator', 'administrator');
  // both directions in KES (the common reference): Uganda to Kenya needs the KES the Kenya partner pays out; Kenya to Uganda brings in the KES net of fee
  const rows = (await db.query<{ day: string; ugke: string; keug: string }>(
    `SELECT to_char(date_trunc('day', p.paid_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day,
            COALESCE(sum(q.dest_amount) FILTER (WHERE p.source_country='UG'), 0)::text AS ugke, COALESCE(sum(q.net_amount) FILTER (WHERE p.source_country='KE'), 0)::text AS keug
       FROM payment p JOIN quote q ON q.id = p.quote_id WHERE p.state IN ('PAID','RECONCILED') AND p.paid_at > $1 GROUP BY 1 ORDER BY 1`, [new Date(now.getTime() - 90 * 86_400_000)])).rows;
  const f = forecastFlows(rows.map((r) => ({ day: r.day, ugke: BigInt(r.ugke), keug: BigInt(r.keug) })));
  const pool = (await db.query<{ bal: string; reserved: string; minimum: string }>(
    `SELECT COALESCE((SELECT balance FROM ledger_balance WHERE account_id = pa.ledger_account_id), 0)::text AS bal,
            COALESCE((SELECT sum(r.amount) FROM reservation r WHERE r.pool_id = pa.id AND r.state='active'), 0)::text AS reserved, pa.minimum_level::text AS minimum
       FROM pool_account pa WHERE pa.partner_ref='sim-bank-ke' AND pa.currency='KES'`)).rows[0];
  const advice = pool ? adviseLiquidity(f, BigInt(pool.bal) - BigInt(pool.reserved), BigInt(pool.minimum)) : { level: 'watch' as const, text: 'No Kenya pool is recorded.', coverDays: null };
  const s = (x: bigint) => x.toString();
  return { advisory: true, usable: f.usable, reason: f.reason, days: f.days, version: f.version, nextUgkeKes: s(f.nextUgke), nextKeugKes: s(f.nextKeug), expectedOffsetBps: f.expectedOffsetBps, expectedResidualKes: s(f.expectedResidual), creditor: f.creditor, backtest: f.backtest, advice };
}
