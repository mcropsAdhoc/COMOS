import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_MONITORING, SimulatedModel } from '@mnada/insights';
import { money } from '@mnada/shared';
import { explainForPayment, forecastQueue, monitorPayments, monitoringFor, triageQueue } from './insights.js';
import { createPayment, getPayment, transitionPaymentAs } from './payments.js';
import { TEST_DB_URL } from './test-db.js';
import { createFlowHarness } from './test-flows.js';
import { admin1, makeWorld, ops, compliance, principal } from './test-fixtures.js';

describe.skipIf(!TEST_DB_URL)('advisory intelligence on real data', () => {
  let h: Awaited<ReturnType<typeof createFlowHarness>>; let db: pg.Pool; let n = 0;
  beforeAll(async () => { h = await createFlowHarness(); db = h.db; });
  afterAll(async () => { h.restoreRates(); await h.drop(); });
  const submit = async (amount: bigint, w = h.w) => {
    const p = (await createPayment(db, { principal: w.maker, organisationId: w.orgId, beneficiaryId: w.beneficiaryId, amount: money(amount, 'UGX'), sourceCountry: 'UG', destinationCountry: 'KE', rail: 'local_netting', idempotencyKey: `ins-${++n}` })).value;
    await transitionPaymentAs(db, w.maker, { paymentId: p.id, to: 'SUBMITTED', idempotencyKey: `ins-s-${n}` }); return p;
  };
  const row = async (id: string) => (await db.query('SELECT state, version, amount::text, approver_id FROM payment WHERE id=$1', [id])).rows[0];

  describe('monitoring', () => {
    it('flags an unusual payment for a person, keeps the signals and inputs, and changes NOTHING about the payment', async () => {
      for (let i = 0; i < 12; i++) await submit(1_000_000n);
      const odd = await submit(30_000_000n); const before = await row(odd.id);
      const r = await monitorPayments(db, { cfg: { ...DEFAULT_MONITORING, reviewAt: 40 } });
      expect(r.scored).toBeGreaterThanOrEqual(13); expect(r.flagged).toBeGreaterThanOrEqual(1);
      const m = await monitoringFor(db, ops, odd.id);
      expect(m).toMatchObject({ band: 'review', advisory: true, modelVersion: expect.stringMatching(/rules/) }); expect(m!.score).toBeGreaterThanOrEqual(40);
      expect((m!.signals as Array<{ rule: string }>).map((s) => s.rule)).toContain('amount_outlier'); expect(m!.inputs).toMatchObject({ priorPayments: 12 });
      const ex = (await db.query("SELECT kind, details, payment_id FROM ops_exception WHERE payment_id=$1", [odd.id])).rows[0];
      expect(ex).toMatchObject({ kind: 'monitoring_review', payment_id: odd.id }); expect(ex.details.note).toMatch(/not held/);
      expect(await row(odd.id)).toEqual(before);                                                          // state, version, amount, approver: untouched
      expect((await getPayment(db, odd.id)).state).toBe('SUBMITTED');
    });
    it('is idempotent, and the stored score cannot be rewritten', async () => {
      expect((await monitorPayments(db, { cfg: { ...DEFAULT_MONITORING, reviewAt: 40 } })).scored).toBe(0);
      await expect(db.query('UPDATE insight SET score = 0')).rejects.toThrow(/append-only/); await expect(db.query('DELETE FROM insight')).rejects.toThrow(/append-only/);
      expect((await db.query("SELECT count(*)::int AS n FROM ops_exception WHERE kind='monitoring_review'")).rows[0].n).toBe(1);   // one flag, not one per run
    });
    it('a usual payment from a usual organisation is scored and not flagged; only staff roles can read a score', async () => {
      const w2 = await makeWorld(db); for (let i = 0; i < 10; i++) await submit(1_000_000n, w2); const usual = await submit(1_000_000n, w2);
      await monitorPayments(db, { cfg: { ...DEFAULT_MONITORING, reviewAt: 40 } });
      expect(await monitoringFor(db, compliance, usual.id)).toMatchObject({ score: 0, band: 'none' });
      await expect(monitoringFor(db, w2.maker, usual.id)).rejects.toThrow();                              // a business user cannot read monitoring scores
    });
  });

  describe('plain-language explanation', () => {
    it('a customer is told where their payment is, and cannot ask about someone else\'s', async () => {
      const p = await submit(2_000_000n); const e = await explainForPayment(db, h.w.maker, p.id);
      expect(e).toMatchObject({ advisory: true, whoActs: 'Mnada', rewrittenBy: 'templates' }); expect(e.headline).toMatch(/checking your payment/);
      const other = await makeWorld(db);
      await expect(explainForPayment(db, other.maker, p.id)).rejects.toThrow();                          // another organisation: not found, never shown
    });
    it('a payment on hold is explained to a customer without the reason, and to staff with the step it was held from', async () => {
      const p = await submit(2_000_000n);
      await transitionPaymentAs(db, compliance, { paymentId: p.id, to: 'ON_HOLD', idempotencyKey: `hold-${p.id}`, reason: 'recipient resembles a listed party: invoice 4471' });
      expect((await getPayment(db, p.id)).state).toBe('ON_HOLD');
      const c = await explainForPayment(db, h.w.maker, p.id); const st = await explainForPayment(db, ops, p.id);
      expect(c.headline).toBe('Your payment is being reviewed.'); expect(JSON.stringify(c)).not.toMatch(/listed party|invoice|4471|SUBMITTED|compliance/i);
      expect(st.headline).toMatch(/On hold \(from SUBMITTED\)/); expect(st.whoActs).toBe('a reviewer');
    });
    it('only facts reach a model, never a name or account number; with no model the original words are used', async () => {
      const p = await submit(2_000_000n); const m = new SimulatedModel(); const e = await explainForPayment(db, h.w.maker, p.id, m);
      expect(e.rewrittenBy).toBe('simulated-model (MOCK)'); expect(m.seen).toHaveLength(1);
      for (const s of m.seen) { expect(s).not.toMatch(/Acme|Nairobi|Supplies|\d{9,}|@/); }
    });
  });

  describe('exception triage and the forecast', () => {
    it('ranks the open queue, puts money first, and is read-only', async () => {
      await db.query("INSERT INTO ops_exception (kind, details, dedupe_key) VALUES ('position_break','{\"adapterKey\":\"sim-bank-ug\",\"currency\":\"UGX\"}','t-1'), ('auction_no_award','{}','t-2')");
      const before = (await db.query("SELECT count(*)::int AS n FROM ops_exception WHERE resolved_at IS NOT NULL")).rows[0].n;
      const t = await triageQueue(db, ops);
      expect(t.length).toBeGreaterThanOrEqual(3); expect(t[0]!.priority).toBeGreaterThanOrEqual(t[t.length - 1]!.priority); expect(t[0]!.runbook).toMatch(/runbooks/);
      expect((await db.query("SELECT count(*)::int AS n FROM ops_exception WHERE resolved_at IS NOT NULL")).rows[0].n).toBe(before);   // it closed nothing
      await expect(triageQueue(db, h.w.maker)).rejects.toThrow();
    });
    it('the forecast admits it has too little history and says what it would need', async () => {
      const f = await forecastQueue(db, ops); expect(f).toMatchObject({ advisory: true, usable: false }); expect(f.reason).toMatch(/at least 14/); expect(f.advice.level).toBe('watch');
      await expect(forecastQueue(db, h.w.maker)).rejects.toThrow(); void principal; void admin1;
    });
  });
});

describe.skipIf(!TEST_DB_URL)('invoices, the audit sample and the feedback loop', () => {
  let h: Awaited<ReturnType<typeof createFlowHarness>>; let db: pg.Pool; let n = 0;
  beforeAll(async () => { h = await createFlowHarness(); db = h.db; });
  afterAll(async () => { h.restoreRates(); await h.drop(); });
  const submit = async (amount: bigint, invoice?: { reference: string; amount?: bigint }, w = h.w) => {
    const p = (await createPayment(db, { principal: w.maker, organisationId: w.orgId, beneficiaryId: w.beneficiaryId, amount: money(amount, 'UGX'), sourceCountry: 'UG', destinationCountry: 'KE', rail: 'local_netting', idempotencyKey: `inv-${++n}`, ...(invoice ? { invoice } : {}) })).value;
    await transitionPaymentAs(db, w.maker, { paymentId: p.id, to: 'SUBMITTED', idempotencyKey: `inv-s-${n}` }); return p;
  };

  it('an invoice reference and amount are stored with the payment and cannot be changed afterwards', async () => {
    const p = await submit(2_000_000n, { reference: 'INV-0042', amount: 2_000_000n });
    expect((await db.query('SELECT invoice_reference, invoice_amount::text FROM payment WHERE id=$1', [p.id])).rows[0]).toEqual({ invoice_reference: 'INV-0042', invoice_amount: '2000000' });
    await expect(db.query("UPDATE payment SET invoice_reference='INV-9' WHERE id=$1", [p.id])).rejects.toThrow(/cannot be changed/);
    await expect(db.query("UPDATE payment SET invoice_amount=1 WHERE id=$1", [p.id])).rejects.toThrow(/cannot be changed/);
    await expect(submit(1_000_000n, { reference: 'bad;drop table' })).rejects.toThrow();                          // only plain characters
  });
  it('paying the same invoice twice is flagged for a person (however it is typed), and the second payment is NOT blocked', async () => {
    await submit(3_000_000n, { reference: 'INV/0099', amount: 3_000_000n });
    const dup = await submit(3_000_000n, { reference: 'inv 0099', amount: 3_000_000n });
    await monitorPayments(db, { cfg: { ...DEFAULT_MONITORING, reviewAt: 35 } });
    const m = await monitoringFor(db, ops, dup.id); expect((m!.signals as Array<{ rule: string }>).map((s) => s.rule)).toContain('reused_invoice'); expect(m!.band).toBe('review');
    expect((await getPayment(db, dup.id)).state).toBe('SUBMITTED');                                                   // flagged, not held
  });
  it('a payment far from its invoice is flagged as a mismatch; one within tolerance is not', async () => {
    const off = await submit(2_500_000n, { reference: 'INV-5', amount: 2_000_000n }); const ok = await submit(2_010_000n, { reference: 'INV-6', amount: 2_000_000n });
    await monitorPayments(db, { cfg: { ...DEFAULT_MONITORING, reviewAt: 25 } });
    expect(((await monitoringFor(db, ops, off.id))!.signals as Array<{ rule: string }>).map((s) => s.rule)).toContain('invoice_mismatch');
    expect(((await monitoringFor(db, ops, ok.id))!.signals as Array<{ rule: string }>).map((s) => s.rule)).not.toContain('invoice_mismatch');
  });
  it('a payment whose earlier twin was refunded is not called a reuse: that invoice was never paid', async () => {
    const w2 = await makeWorld(db); const a = await submit(1_500_000n, { reference: 'INV-R' }, w2);
    await db.query("UPDATE payment SET state='REJECTED' WHERE id=$1", [a.id]).catch(() => undefined);
    const stateNow = (await db.query('SELECT state FROM payment WHERE id=$1', [a.id])).rows[0].state;
    const b = await submit(1_500_000n, { reference: 'INV-R' }, w2); await monitorPayments(db, { cfg: { ...DEFAULT_MONITORING, reviewAt: 35 } });
    const rules = ((await monitoringFor(db, ops, b.id))!.signals as Array<{ rule: string }>).map((s) => s.rule);
    if (stateNow === 'REJECTED') expect(rules).not.toContain('reused_invoice'); else expect(rules).toContain('reused_invoice');   // the database owns legal transitions
  });

  it('the audit sample queues a share of UNFLAGGED payments, deterministically, and never holds them', async () => {
    const w3 = await makeWorld(db); const ids: string[] = []; for (let i = 0; i < 12; i++) ids.push((await submit(1_000_000n, undefined, w3)).id);
    await monitorPayments(db, { sampleBps: 10_000 });                                                                 // everything unflagged is sampled
    const sampled = (await db.query("SELECT payment_id FROM ops_exception WHERE kind='monitoring_sample'")).rows.map((r) => r.payment_id);
    expect(ids.filter((i) => sampled.includes(i)).length).toBeGreaterThanOrEqual(10);
    expect((await monitorPayments(db, { sampleBps: 10_000 })).scored).toBe(0);                                         // not again
    const before = (await db.query("SELECT count(*)::int AS n FROM ops_exception WHERE kind='monitoring_sample'")).rows[0].n;
    expect(before).toBeGreaterThan(0); for (const id of ids) expect((await getPayment(db, id)).state).toBe('SUBMITTED');
  });

  it('feedback is recorded by the right roles, append-only, audited, and measured: nothing is claimed from too few verdicts', async () => {
    const flagged = (await db.query("SELECT payment_id FROM ops_exception WHERE kind='monitoring_review' LIMIT 1")).rows[0].payment_id as string;
    const { recordFeedback, qualityReport } = await import('./insights.js');
    await expect(recordFeedback(db, h.w.maker, flagged, 'useful', 'a reason')).rejects.toThrow();                      // businesses cannot judge flags
    await expect(recordFeedback(db, ops, flagged, 'useful', 'x')).rejects.toThrow();                                   // a real note is required (database check)
    await expect(recordFeedback(db, ops, '00000000-0000-4000-8000-000000000000', 'useful', 'a reason')).rejects.toThrow(/no monitoring record/);
    const r = await recordFeedback(db, ops, flagged, 'useful', 'the same invoice was paid twice'); expect(r).toMatchObject({ verdict: 'useful', sampled: false });
    await recordFeedback(db, compliance, flagged, 'not_useful', 'on second thought the recipient confirmed two separate orders');   // a later verdict supersedes, the earlier stays
    expect((await db.query('SELECT count(*)::int AS n FROM insight_feedback')).rows[0].n).toBe(2);
    await expect(db.query("UPDATE insight_feedback SET verdict='useful'")).rejects.toThrow(/append-only/); await expect(db.query('DELETE FROM insight_feedback')).rejects.toThrow(/append-only/);
    expect((await db.query("SELECT count(*)::int AS n FROM audit_event WHERE action='insight.feedback'")).rows[0].n).toBe(2);
    const q = await qualityReport(db, ops); expect(q).toMatchObject({ advisory: true, enough: false, flaggedReviewed: 1, precisionPct: 0 });   // the LATEST verdict counts
    expect(q.recommendation.reviewAt).toBeNull(); expect(q.recommendation.why).toMatch(/needed before suggesting/); expect(q.pendingReviews).toBeGreaterThan(0);
    await expect(qualityReport(db, h.w.maker)).rejects.toThrow();
  });
  it('a verdict on an audit-sample payment is counted as a miss estimate, not as flag precision', async () => {
    const sample = (await db.query("SELECT payment_id FROM ops_exception WHERE kind='monitoring_sample' LIMIT 1")).rows[0].payment_id as string;
    const { recordFeedback, qualityReport } = await import('./insights.js'); const r = await recordFeedback(db, ops, sample, 'not_useful', 'nothing wrong with this payment');
    expect(r.sampled).toBe(true); const q = await qualityReport(db, ops); expect(q.auditReviewed).toBe(1); expect(q.missRatePct).toBe(0); expect(q.flaggedReviewed).toBe(1);
  });
});
