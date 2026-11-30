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
