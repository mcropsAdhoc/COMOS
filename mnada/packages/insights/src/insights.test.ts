import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { inAuditSample, measureQuality, normaliseInvoice, adviseLiquidity, assertNoPersonalData, DEFAULT_MONITORING, explainPayment, forecastFlows, NoModel, polish, type PastPayment, scoreMonitoring, SimulatedModel, triageExceptions } from './index.js';

const D = 86_400_000; const NOW = new Date('2026-06-15T12:00:00Z');
const hist = (n: number, amount: bigint, spacingDays = 1): PastPayment[] => Array.from({ length: n }, (_, i) => ({ amount, createdAt: new Date(NOW.getTime() - (n - i) * spacingDays * D), beneficiaryId: 'b1' }));
const facts = (amount: bigint, over: object = {}) => ({ amount, createdAt: NOW, beneficiaryId: 'b1', beneficiaryFirstSeenAt: null, ...over });

describe('monitoring', () => {
  it('a usual payment from a usual organisation scores nothing', () => {
    const r = scoreMonitoring(facts(1_000_000n), hist(20, 1_000_000n), 5_000_000n); expect(r).toMatchObject({ score: 0, band: 'none', signals: [] });
  });
  it('a first payment from a new organisation is not flagged for lack of history (no signal can be computed from nothing)', () => {
    expect(scoreMonitoring(facts(9_000_000n), [], null).signals).toEqual([]);
  });
  it('velocity: many payments in a day against a usual one a day', () => {
    const burst = [...hist(20, 1_000_000n), ...Array.from({ length: 6 }, (_, i) => ({ amount: 1_000_000n, createdAt: new Date(NOW.getTime() - i * 3_600_000), beneficiaryId: 'b1' }))];
    expect(scoreMonitoring(facts(1_000_000n), burst, null).signals.map((s) => s.rule)).toContain('velocity');
  });
  it('structuring: several payments just under the per-payment limit', () => {
    const near = [...hist(10, 1_000_000n), ...[1, 2].map((d) => ({ amount: 4_800_000n, createdAt: new Date(NOW.getTime() - d * D), beneficiaryId: 'b1' }))];
    const r = scoreMonitoring(facts(4_900_000n), near, 5_000_000n); expect(r.signals.map((s) => s.rule)).toContain('structuring'); expect(r.signals.find((s) => s.rule === 'structuring')!.values.recent).toBe(3);
    expect(scoreMonitoring(facts(2_000_000n), near, 5_000_000n).signals.map((s) => s.rule)).not.toContain('structuring');      // a payment well under the limit is not structuring
  });
  it('amount outlier: measured against this organisation, so a large payer is not flagged for being large', () => {
    expect(scoreMonitoring(facts(60_000_000n), hist(12, 1_000_000n), null).signals.map((s) => s.rule)).toContain('amount_outlier');
    expect(scoreMonitoring(facts(60_000_000n), hist(12, 55_000_000n), null).signals.map((s) => s.rule)).not.toContain('amount_outlier');
    expect(scoreMonitoring(facts(1_000_000n), hist(12, 1_000_000n), null).signals).toEqual([]);                      // identical history still has a scale
  });
  it('dormant then active, and a brand-new recipient taking a big share', () => {
    expect(scoreMonitoring(facts(1_000_000n), hist(8, 1_000_000n, 1).map((p) => ({ ...p, createdAt: new Date(p.createdAt.getTime() - 100 * D) })), null).signals.map((s) => s.rule)).toContain('dormant_then_active');
    const r = scoreMonitoring(facts(30_000_000n, { beneficiaryFirstSeenAt: new Date(NOW.getTime() - 3_600_000) }), hist(20, 1_000_000n), null);
    expect(r.signals.map((s) => s.rule)).toContain('new_recipient_large');
  });
  it('stacked signals reach the review band; every signal names its numbers; the score is capped at 100', () => {
    const past = [...hist(15, 1_000_000n), ...[1, 2].map((d) => ({ amount: 4_900_000n, createdAt: new Date(NOW.getTime() - d * 3_600_000), beneficiaryId: 'b1' }))];
    const r = scoreMonitoring(facts(4_950_000n, { beneficiaryFirstSeenAt: new Date(NOW.getTime() - 3_600_000) }), past, 5_000_000n);
    expect(r.band).toBe('review'); expect(r.score).toBeLessThanOrEqual(100); expect(r.score).toBeGreaterThanOrEqual(DEFAULT_MONITORING.reviewAt);
    for (const s of r.signals) { expect(s.detail.length).toBeGreaterThan(10); expect(Object.keys(s.values).length).toBeGreaterThan(0); }
    expect(r.inputs).toMatchObject({ priorPayments: 17 }); expect(r.modelVersion).toMatch(/rules/);
  });
  it('when every rule fires the raw total is above 100, and the score is still capped at 100', () => {
    const past = [...hist(15, 1_000_000n), ...[1, 2, 3, 4].map((h) => ({ amount: 4_900_000n, createdAt: new Date(NOW.getTime() - h * 3_600_000), beneficiaryId: 'b1' }))];
    const r = scoreMonitoring(facts(4_950_000n, { beneficiaryFirstSeenAt: new Date(NOW.getTime() - 3_600_000) }), past, 5_000_000n, { ...DEFAULT_MONITORING, newBeneficiaryShareBps: 1000 });
    expect(r.signals.map((s) => s.rule).sort()).toEqual(['amount_outlier', 'new_recipient_large', 'structuring', 'velocity']);
    expect(r.signals.reduce((s, x) => s + x.weight, 0)).toBe(110); expect(r.score).toBe(100);
  });
  it('property: always within 0 to 100, deterministic, and never mentions anything but numbers it was given', () => {
    fc.assert(fc.property(fc.array(fc.record({ amount: fc.bigInt({ min: 1n, max: 10n ** 12n }), ageH: fc.integer({ min: 1, max: 24 * 200 }) }), { maxLength: 60 }), fc.bigInt({ min: 1n, max: 10n ** 12n }), (rows, amount) => {
      const past = rows.map((r) => ({ amount: r.amount, createdAt: new Date(NOW.getTime() - r.ageH * 3_600_000), beneficiaryId: 'b' }));
      const a = scoreMonitoring(facts(amount), past, 10n ** 9n); const b = scoreMonitoring(facts(amount), past, 10n ** 9n);
      return a.score >= 0 && a.score <= 100 && JSON.stringify(a) === JSON.stringify(b) && a.signals.every((s) => s.weight > 0);
    }), { numRuns: 200 });
  });
});

describe('plain-language explanation', () => {
  const base = { amount: '10,000,000', currency: 'UGX', destAmount: '343,792.50', destCurrency: 'KES', createdAt: new Date(NOW.getTime() - 3_600_000), lastChangeAt: new Date(NOW.getTime() - 5 * 60_000), now: NOW, audience: 'customer' as const, heldFrom: null as string | null };
  const states = ['DRAFT', 'SUBMITTED', 'SCREENING', 'QUOTED', 'APPROVED', 'AWAITING_FUNDS', 'FUNDED', 'RESERVED', 'PAYOUT_INSTRUCTED', 'PAYOUT_UNKNOWN', 'PAID', 'ON_HOLD', 'REFUND_PENDING', 'REFUNDED', 'REJECTED', 'EXPIRED'];
  it('every state has a headline, a next step, someone responsible and a typical wait; none is empty or says "failed" for an unknown result', () => {
    for (const state of states) { const e = explainPayment({ ...base, state, ...(state === 'ON_HOLD' ? { heldFrom: 'QUOTED' } : {}) }); expect(e.headline.length, state).toBeGreaterThan(8); expect(e.whatHappensNext.length, state).toBeGreaterThan(20); expect(e.typicalWait.length).toBeGreaterThan(3); }
    const unk = explainPayment({ ...base, state: 'PAYOUT_UNKNOWN' }); expect(unk.whatHappensNext).toMatch(/not mean it failed/); expect(unk.whatHappensNext).toMatch(/will not send the payment again/);
  });
  it('tells the customer what only they can do, and when nothing is needed', () => {
    expect(explainPayment({ ...base, state: 'AWAITING_FUNDS' })).toMatchObject({ whoActs: 'you', needsYourAction: true });
    expect(explainPayment({ ...base, state: 'PAID' })).toMatchObject({ whoActs: 'nobody', needsYourAction: false }); expect(explainPayment({ ...base, state: 'PAID' }).headline).toContain('343,792.50 KES');
    expect(explainPayment({ ...base, state: 'PAYOUT_INSTRUCTED' }).whoActs).toBe('the partner');
  });
  it('a customer is never told why a payment is on hold; staff are told which step it was held from', () => {
    const c = explainPayment({ ...base, state: 'ON_HOLD', heldFrom: 'QUOTED' }); const s = explainPayment({ ...base, audience: 'staff', state: 'ON_HOLD', heldFrom: 'QUOTED' });
    expect(c.headline).toBe('Your payment is being reviewed.'); expect(JSON.stringify(c)).not.toMatch(/QUOTED|sanction|compliance|screening|match/i); expect(s.headline).toMatch(/from QUOTED/);
  });
  it('is deterministic: the same facts always give the same words', () => { expect(explainPayment({ ...base, state: 'QUOTED' })).toEqual(explainPayment({ ...base, state: 'QUOTED' })); });
});

describe('exception triage', () => {
  const open = (id: string, kind: string, ageH: number, details: Record<string, unknown> = {}, paymentId: string | null = null) => ({ id, kind, details, createdAt: new Date(NOW.getTime() - ageH * 3_600_000), paymentId });
  it('puts money-at-risk first, then age, and names the runbook', () => {
    const t = triageExceptions([open('a', 'monitoring_review', 1), open('b', 'position_break', 1), open('c', 'auction_no_award', 30)], [], NOW);
    expect(t.map((x) => x.id)).toEqual(['b', 'c', 'a']); expect(t[0]).toMatchObject({ runbook: 'docs/runbooks/reconciliation-break.md' }); expect(t[0]!.factors.join()).toMatch(/money or the books/);
    expect(t.every((x) => x.priority >= 0 && x.priority <= 100)).toBe(true);
  });
  it('finds the closest earlier case of the SAME kind and quotes what was decided, as a suggestion', () => {
    const past = [{ id: 'r1', kind: 'unknown_statement_line', details: { adapterKey: 'sim-bank-ug', direction: 'out', currency: 'UGX' }, resolution: 'partner confirmed it was a bank fee; no payment affected' },
      { id: 'r2', kind: 'unknown_statement_line', details: { adapterKey: 'sim-bank-ke', direction: 'in', currency: 'KES' }, resolution: 'refund from the partner for a duplicate' }, { id: 'r3', kind: 'position_break', details: { adapterKey: 'sim-bank-ug', direction: 'out' }, resolution: 'timing' }];
    const [t] = triageExceptions([open('x', 'unknown_statement_line', 2, { adapterKey: 'sim-bank-ug', direction: 'out', currency: 'UGX' })], past, NOW);
    expect(t!.similar[0]).toMatchObject({ id: 'r1' }); expect(t!.similar.map((s) => s.id)).not.toContain('r3'); expect(t!.suggestion).toMatch(/Check this one is really the same/); expect(t!.suggestion).toContain('bank fee');
  });
  it('with no similar case it says so and still names the runbook; identifiers do not count as similarity', () => {
    const [t] = triageExceptions([open('x', 'fx_moved', 1, { batch: '3f2b6c1e-aaaa-bbbb-cccc-123456789abc' })], [{ id: 'r', kind: 'fx_moved', details: { batch: '99999999-aaaa-bbbb-cccc-123456789abc' }, resolution: 'accepted the move after checking the rate' }], NOW);
    expect(t!.similar.length).toBe(1); expect(triageExceptions([open('y', 'fx_moved', 1)], [], NOW)[0]!.suggestion).toMatch(/No similar earlier case/);
  });
});

describe('flow forecast', () => {
  const days = (n: number, f: (i: number) => [bigint, bigint]) => Array.from({ length: n }, (_, i) => { const [a, b] = f(i); return { day: new Date(Date.UTC(2026, 4, 1 + i)).toISOString().slice(0, 10), ugke: a, keug: b }; });
  it('refuses to forecast from too little history, and says why', () => { const f = forecastFlows(days(10, () => [100n, 50n])); expect(f).toMatchObject({ usable: false, days: 10 }); expect(f.reason).toMatch(/at least 14/); });
  it('a steady business is forecast well, with the error it actually had', () => {
    const f = forecastFlows(days(30, (i) => [10_000_000n + BigInt(i % 3) * 100_000n, 4_000_000n + BigInt(i % 2) * 50_000n]));
    expect(f.usable).toBe(true); expect(f.creditor).toBe('KE'); expect(f.expectedOffsetBps).toBeGreaterThan(3500); expect(f.expectedOffsetBps).toBeLessThan(4500); expect(f.backtest.mapeBps).toBeLessThan(500); expect(f.backtest.folds).toBeGreaterThan(10);
  });
  it('an erratic business is forecast badly, and the stated error says so', () => {
    const f = forecastFlows(days(30, (i) => [BigInt(1 + ((i * 7919) % 13)) * 1_000_000n, BigInt(1 + ((i * 104729) % 11)) * 500_000n])); expect(f.backtest.mapeBps!).toBeGreaterThan(2000);
  });
  it('liquidity advice: ok, watch, act; and it admits when it has no forecast', () => {
    const f = forecastFlows(days(30, () => [10_000_000n, 4_000_000n]));
    expect(adviseLiquidity(f, 100_000_000n, 1_000_000n)).toMatchObject({ level: 'ok' }); expect(adviseLiquidity(f, 15_000_000n, 1_000_000n).level).toBe('watch'); expect(adviseLiquidity(f, 10_500_000n, 1_000_000n).level).toBe('act');
    expect(adviseLiquidity(forecastFlows([]), 1n, 1n)).toMatchObject({ level: 'watch', coverDays: null });
  });
  it('property: offset plus residual is the bigger side; offset is within 0 to 100%', () => {
    fc.assert(fc.property(fc.array(fc.tuple(fc.bigInt({ min: 0n, max: 10n ** 10n }), fc.bigInt({ min: 0n, max: 10n ** 10n })), { minLength: 14, maxLength: 60 }), (rows) => {
      const f = forecastFlows(days(rows.length, (i) => rows[i]!)); const big = f.nextUgke > f.nextKeug ? f.nextUgke : f.nextKeug;
      return f.expectedOffsetBps >= 0 && f.expectedOffsetBps <= 10_000 && (f.nextUgke < f.nextKeug ? f.nextKeug - f.nextUgke : f.nextUgke - f.nextKeug) === f.expectedResidual && f.expectedResidual <= big;
    }), { numRuns: 100 });
  });
});

describe('the model seam', () => {
  it('refuses to hand a model names, account numbers, emails or phone numbers', () => {
    for (const bad of ['pay Acme Trading Ltd today', 'account 0011223344556', 'mail a.person@example.com', '+256 700 123 456 called', 'IBAN GB29NWBK60161331926819']) expect(() => assertNoPersonalData(bad), bad).toThrow(/refusing/);
    expect(() => assertNoPersonalData('Your payment is waiting for your approver. The fee was 35,000 UGX.')).not.toThrow();
  });
  it('rephrases through a model when one is connected, falls back to the original words when none is or the text is unsafe, and records which did the work', async () => {
    const m = new SimulatedModel(); expect(await polish(m, 'explain', 'Your payment is waiting.')).toEqual({ text: 'Your payment is waiting.', by: 'simulated-model (MOCK)' });
    expect(await polish(new NoModel(), 'explain', 'Your payment is waiting.')).toEqual({ text: 'Your payment is waiting.', by: 'templates' });
    expect(await polish(m, 'explain', 'Pay Acme Trading Ltd')).toEqual({ text: 'Pay Acme Trading Ltd', by: 'templates' }); expect(m.seen).toHaveLength(1);              // the unsafe text never reached it
    expect(await polish({ name: 'bad', rephrase: async () => { throw new Error('down'); } }, 'explain', 'ok text')).toEqual({ text: 'ok text', by: 'templates' });
  });
});

describe('invoice checks', () => {
  const inv = (ref: string, over: Partial<PastPayment> = {}): PastPayment => ({ amount: 5_000_000n, createdAt: new Date(NOW.getTime() - 3 * D), beneficiaryId: 'b1', invoiceReference: ref, active: true, ...over });
  const f = (ref: string | null, invAmount: bigint | null, amount = 5_000_000n) => ({ amount, createdAt: NOW, beneficiaryId: 'b1', beneficiaryFirstSeenAt: null, invoiceReference: ref, invoiceAmount: invAmount });
  it('the same invoice number, however it is typed, is recognised: case, spaces and punctuation do not hide it', () => {
    for (const typed of ['INV-0042', 'inv 0042', 'Inv/0042', 'inv0042']) expect(normaliseInvoice(typed)).toBe('inv0042');
    const r = scoreMonitoring(f('INV/0042', null), [...hist(10, 5_000_000n), inv('inv 0042')], null);
    expect(r.signals.find((s) => s.rule === 'reused_invoice')).toMatchObject({ weight: 40, values: { earlier: 1, sameRecipient: 1 } }); expect(r.signals.find((s) => s.rule === 'reused_invoice')!.detail).toMatch(/same recipient/);
  });
  it('an invoice on a payment that was rejected, expired or refunded was never paid, so it is not a reuse', () => {
    expect(scoreMonitoring(f('INV-1', null), [inv('INV-1', { active: false })], null).signals).toEqual([]);
    expect(scoreMonitoring(f('INV-1', null), [inv('INV-9')], null).signals).toEqual([]);                    // a different invoice
    expect(scoreMonitoring(f(null, null), [inv('INV-1')], null).signals).toEqual([]);                       // no invoice given: nothing to compare
  });
  it('reuse to a DIFFERENT recipient is called out as such', () => {
    const r = scoreMonitoring(f('INV-7', null), [inv('INV-7', { beneficiaryId: 'other' })], null); expect(r.signals[0]!.detail).toMatch(/different recipient/);
  });
  it('an amount that does not match its invoice is a mismatch beyond the tolerance, and not within it', () => {
    expect(scoreMonitoring(f('INV-2', 5_000_000n, 5_040_000n), [], null).signals).toEqual([]);                // 0.8% apart: within 1%
    const r = scoreMonitoring(f('INV-2', 5_000_000n, 5_500_000n), [], null); expect(r.signals[0]).toMatchObject({ rule: 'invoice_mismatch', weight: 30, values: { differenceBps: 1000 } }); expect(r.signals[0]!.detail).toMatch(/above the invoice by 10\.0%/);
    expect(scoreMonitoring(f('INV-2', 5_000_000n, 4_000_000n), [], null).signals[0]!.detail).toMatch(/below/);
  });
});

describe('closing the loop: measuring the flags', () => {
  const rows = (spec: Array<[number, string, 'useful' | 'not_useful', boolean?]>) => spec.map(([score, rule, verdict, sampled]) => ({ score, rules: [rule], verdict, sampled: !!sampled }));
  it('refuses to suggest anything from too few verdicts, and says how many are needed', () => {
    const q = measureQuality(rows([[70, 'velocity', 'useful'], [65, 'velocity', 'not_useful']]), 60);
    expect(q).toMatchObject({ enough: false, flaggedReviewed: 2, precisionPct: 50 }); expect(q.recommendation).toMatchObject({ reviewAt: null }); expect(q.recommendation.why).toMatch(/20 are needed/);
  });
  it('reports precision overall and per rule, with an interval that is wide on a small sample', () => {
    const data = rows([...Array.from({ length: 12 }, (): [number, string, 'useful'] => [80, 'reused_invoice', 'useful']), ...Array.from({ length: 12 }, (): [number, string, 'not_useful'] => [62, 'velocity', 'not_useful']), ...Array.from({ length: 4 }, (): [number, string, 'useful'] => [90, 'velocity', 'useful'])]);
    const q = measureQuality(data, 60);
    expect(q.enough).toBe(true); expect(q.flaggedReviewed).toBe(28); expect(String(q.precisionPct)).toBe('57.1');   // 16 of 28
    expect(q.byRule.find((r) => r.rule === 'reused_invoice')).toMatchObject({ reviewed: 12, useful: 12, precisionPct: 100 }); expect(q.byRule.find((r) => r.rule === 'velocity')).toMatchObject({ reviewed: 16, useful: 4, precisionPct: 25 });
    expect(q.precisionInterval![0]).toBeLessThan(q.precisionPct!); expect(q.precisionInterval![1]).toBeGreaterThan(q.precisionPct!);
  });
  it('suggests the lowest threshold that would have reached the target, as advice with its trade-off', () => {
    const data = rows([...Array.from({ length: 14 }, (): [number, string, 'not_useful'] => [62, 'velocity', 'not_useful']), ...Array.from({ length: 14 }, (): [number, string, 'useful'] => [85, 'reused_invoice', 'useful'])]);
    const q = measureQuality(data, 60); expect(q.recommendation.reviewAt).toBe(65); expect(q.recommendation.why).toMatch(/suggestion; a person changes the setting/); expect(q.recommendation.why).toMatch(/more missed cases/);
  });
  it('estimates what is being MISSED only from the audit sample of unflagged payments, and keeps those apart from the flagged ones', () => {
    const data = rows([...Array.from({ length: 20 }, (): [number, string, 'useful'] => [70, 'velocity', 'useful']), ...Array.from({ length: 47 }, (): [number, string, 'not_useful', boolean] => [10, 'none', 'not_useful', true]), ...Array.from({ length: 3 }, (): [number, string, 'useful', boolean] => [12, 'none', 'useful', true])]);
    const q = measureQuality(data, 60); expect(q).toMatchObject({ flaggedReviewed: 20, auditReviewed: 50, auditUseful: 3, missRatePct: 6 }); expect(q.precisionPct).toBe(100);
    expect(measureQuality(rows([]), 60)).toMatchObject({ missRatePct: null, precisionPct: null });
  });
  it('the audit sample is deterministic, close to its rate, and a rate of zero selects nothing', () => {
    const ids = Array.from({ length: 20_000 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    const hit = ids.filter((id) => inAuditSample(id, 200)).length; expect(hit).toBeGreaterThan(300); expect(hit).toBeLessThan(500);                 // about 2% of 20,000
    expect(ids.every((id) => inAuditSample(id, 200) === inAuditSample(id, 200))).toBe(true); expect(ids.some((id) => inAuditSample(id, 0))).toBe(false); expect(ids.every((id) => inAuditSample(id, 10_000))).toBe(true);
  });
});
