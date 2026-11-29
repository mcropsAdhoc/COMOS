import type { AdapterStatus, PayoutAdapter, CollectionAdapter, StatementLine, WebhookEvent } from '@mnada/adapters';
import { money } from '@mnada/shared';
import { SimulatedPartner } from '@mnada/simulators';
import { describe, expect, it } from 'vitest';
import { CHECKS, type ConformanceSubject, runConformance } from './conformance.js';

type Both = PayoutAdapter & CollectionAdapter;
const subjectFor = (sim: SimulatedPartner, adapter: Both = sim): ConformanceSubject => ({
  key: sim.adapterKey, adapter, currency: 'UGX',
  driver: {
    async buyerPays(ref, amount) { sim.buyerPays(ref, amount); },
    async settleAll() { sim.settleAll(); },
    async webhooks() { return sim.drainWebhooks(); },
    forgeWebhook: () => sim.forge({ eventId: 'x', type: 'payout.succeeded', externalRef: 'y', occurredAt: new Date().toISOString(), sequence: 1 }),
    loseNextResponse(when) { sim.next(when === 'before' ? 'timeout_before' : 'timeout_after'); },
  },
});

/** Wraps an adapter so one behaviour is wrong in the way that loses money. The suite must notice each. */
const broken = (sim: SimulatedPartner, over: Partial<Both>): Both => new Proxy(sim as Both, { get: (t, p, r) => (p in over ? (over as Record<string | symbol, unknown>)[p] : Reflect.get(t, p, r)) });

describe('adapter conformance suite', () => {
  it('the simulated partner passes every check (the reference for what a real adapter must do)', async () => {
    const r = await runConformance(subjectFor(new SimulatedPartner('sim-conf-1')));
    expect(r.results.filter((x) => !x.ok)).toEqual([]);
    expect(r.ok).toBe(true); expect(r.results.length).toBe(CHECKS.length); expect(CHECKS.length).toBeGreaterThanOrEqual(11);
  });

  const fails = async (label: string, make: (sim: SimulatedPartner) => Both, expectIn: RegExp) => {
    it(`catches an adapter that ${label}`, async () => {
      const sim = new SimulatedPartner(`sim-bad-${Math.random().toString(36).slice(2, 7)}`);
      const r = await runConformance(subjectFor(sim, make(sim)));
      expect(r.ok).toBe(false);
      expect(r.results.filter((x) => !x.ok).map((x) => `${x.name}: ${x.error}`).join('\n')).toMatch(expectIn);
    });
  };
  let counter = 0;
  fails('is not idempotent: every repeat of an instruction pays again', (sim) => broken(sim, { instruct: async (req, key) => sim.instruct(req, `${key}#${++counter}`) }), /more than one payout reference|shows it \d+ times/);
  fails('cannot be asked by our key', (sim) => broken(sim, { capabilities: () => ({ ...sim.capabilities(), statusByIdempotencyKey: false }) }), /cannot be asked "did you do this\?"/);
  fails('throws when asked about something it has never seen', (sim) => broken(sim, { status: async (q) => { const r = await sim.status(q); if (r.kind === 'not_found') throw new Error('404'); return r; } }), /not_found|expected not_found|404/);
  fails('accepts any webhook, whoever sent it', (sim) => broken(sim, { verifyWebhook: (_h, body): WebhookEvent => ({ eventId: 'e', type: 'payout.succeeded', externalRef: 'x', occurredAt: new Date(), sequence: 1, ...(body.length ? {} : {}) }) }), /ACCEPTED: anyone could tell us a payment succeeded/);
  fails('reports a statement that is one unit off', (sim) => broken(sim, { statement: async (a, b): Promise<StatementLine[]> => (await sim.statement(a, b)).map((l) => ({ ...l, amount: money(l.amount.amount + 1n, l.amount.currency) })) }), /must agree exactly|shows .* the status shows/);
  // eslint-disable-next-line no-restricted-syntax -- this deliberately reproduces the floating point bug the suite must catch
  fails('rounds big amounts through a floating point number', (sim) => broken(sim, { status: async (q): Promise<AdapterStatus> => { const r = await sim.status(q); return r.kind === 'succeeded' ? { ...r, amount: money(BigInt(Number(r.amount.amount)), r.amount.currency) } : r; } }), /floating point/);
  fails('forgets a payout it has made when we ask by key', (sim) => broken(sim, { status: async (q) => { const r = await sim.status(q); return r.kind === 'succeeded' ? { kind: 'not_found' } : r; } }), /the partner acted, but asking by our key says not_found|expected succeeded/);

  it('fails, rather than skips, when the sandbox cannot simulate a lost response: that behaviour cannot be proven', async () => {
    const sim = new SimulatedPartner('sim-conf-nolose'); const subj = subjectFor(sim); delete subj.driver.loseNextResponse;
    const r = await runConformance(subj);
    expect(r.ok).toBe(false);
    expect(r.results.filter((x) => !x.ok).map((x) => x.error).join(' ')).toMatch(/cannot loseNextResponse/);
  });
});

// ====================================================================== stablecoin and liquidity behaviours (M9)
import type { LiquidityProvider, PayoutRequest, StablecoinRail } from '@mnada/adapters';
import { runLiquidityConformance, runStablecoinConformance, STABLECOIN_CHECKS, LIQUIDITY_CHECKS, type LiquiditySubject, type StablecoinSubject } from './conformance.js';

const stableSubject = (sim: SimulatedPartner, adapter: StablecoinRail & Both = sim): StablecoinSubject => ({
  key: sim.adapterKey, adapter, token: 'TESTUSD', debitCurrency: 'UGX', creditCurrency: 'KES',
  driver: { async settleAll() { sim.settleAll(); }, holdNextBeforeBroadcast() { sim.nextChain('held'); }, failNextOnChain() { sim.nextChain('chain_failed'); } },
});
const lpSubject = (sim: SimulatedPartner, adapter: LiquidityProvider = sim): LiquiditySubject => ({
  key: sim.adapterKey, adapter, debitCurrency: 'UGX', creditCurrency: 'KES', driver: { async settleAll() { sim.settleAll(); }, declineNextBid() { sim.declineNextBid(); } },
});
const mkStable = () => { const s = new SimulatedPartner(`sim-sc-${Math.random().toString(36).slice(2, 7)}`).enableStablecoin('TESTUSD'); s.setSettlementRate('UGX', 'KES', '0.1'); return s; };
const mkLp = () => { const s = new SimulatedPartner(`sim-lq-${Math.random().toString(36).slice(2, 7)}`).enableLiquidity(10); s.setSettlementRate('UGX', 'KES', '0.1'); return s; };
const wrap = <T extends object>(sim: T, over: Partial<Record<keyof SimulatedPartner, unknown>>): T => new Proxy(sim, { get: (t, p, r) => (p in over ? (over as Record<string | symbol, unknown>)[p] : Reflect.get(t, p, r)) });

describe('stablecoin conformance', () => {
  it('the simulated provider passes every check', async () => {
    const r = await runStablecoinConformance(stableSubject(mkStable()));
    expect(r.results.filter((x) => !x.ok)).toEqual([]); expect(r.results).toHaveLength(STABLECOIN_CHECKS.length);
  });
  const caught = (label: string, make: (s: SimulatedPartner) => StablecoinRail & Both, re: RegExp) => it(`catches a provider that ${label}`, async () => {
    const sim = mkStable(); const r = await runStablecoinConformance(stableSubject(sim, make(sim)));
    expect(r.ok).toBe(false); expect(r.results.filter((x) => !x.ok).map((x) => x.error).join('\n')).toMatch(re);
  });
  caught('says "cancelled" for a transfer that already paid (Mnada would then pay twice by bank)', (s) => wrap(s, { cancel: async (k: string) => { const c = await s.cancel(k); return c === 'too_late' ? 'cancelled' : c; } }) as never, /paying twice/);
  caught('quotes a price that is not plain decimal text', (s) => wrap(s, { quote: async (t: string) => ({ ...(await s.quote(t)), price: '1e0' }) }) as never, /plain decimal text/);
  caught('quotes any token', (s) => wrap(s, { quote: async (t: string) => ({ token: t, price: '1.0000', asOf: new Date() }) }) as never, /unsupported token must fail/);
  caught('accepts a token it does not support', (s) => wrap(s, { instruct: async (req: PayoutRequest, k: string) => s.instruct({ ...req, token: 'TESTUSD' }, k) }) as never, /wrong token must be rejected/);
  caught('shows a cancelled transfer as paid on its statement', (s) => wrap(s, { statement: async (a: Date, b: Date) => [...(await s.statement(a, b)), ...[...(s as unknown as { records: Map<string, { state: string; idempotencyKey: string; amount: ReturnType<typeof money>; externalRef: string; occurredAt: Date }> }).records.values()].filter((r) => r.state === 'failed').map((r) => ({ externalRef: r.externalRef, idempotencyKey: r.idempotencyKey, direction: 'out' as const, amount: r.amount, occurredAt: r.occurredAt, description: 'x' }))] }) as never, /appears on the statement as paid/);
  it('fails, rather than skips, when the sandbox cannot hold a transfer before the chain', async () => {
    const sim = mkStable(); const subj = stableSubject(sim); delete subj.driver.holdNextBeforeBroadcast;
    const r = await runStablecoinConformance(subj); expect(r.ok).toBe(false);
    expect(r.results.filter((x) => !x.ok).map((x) => x.error).join(' ')).toMatch(/cannot holdNextBeforeBroadcast/);
  });
});

describe('liquidity provider conformance', () => {
  it('the simulated provider passes every check', async () => {
    const r = await runLiquidityConformance(lpSubject(mkLp()));
    expect(r.results.filter((x) => !x.ok)).toEqual([]); expect(r.results).toHaveLength(LIQUIDITY_CHECKS.length);
  });
  const caught = (label: string, make: (s: SimulatedPartner) => LiquidityProvider, re: RegExp) => it(`catches a provider that ${label}`, async () => {
    const sim = mkLp(); const r = await runLiquidityConformance(lpSubject(sim, make(sim)));
    expect(r.ok).toBe(false); expect(r.results.filter((x) => !x.ok).map((x) => x.error).join('\n')).toMatch(re);
  });
  caught('bids in the wrong currency', (s) => wrap(s, { requestBid: async (q: Parameters<SimulatedPartner['requestBid']>[0]) => { const r = await s.requestBid(q); return r.kind === 'bid' ? { ...r, debit: money(r.debit.amount, 'KES') } : r; } }) as never, /positive amount in the requested debit currency/);
  caught('bids a price that has already expired', (s) => wrap(s, { requestBid: async (q: Parameters<SimulatedPartner['requestBid']>[0]) => { const r = await s.requestBid(q); return r.kind === 'bid' ? { ...r, validUntil: new Date(Date.now() - 1000) } : r; } }) as never, /valid beyond now/);
  caught('throws instead of declining', (s) => wrap(s, { requestBid: async () => { throw new Error('no thanks'); } }) as never, /no thanks/);
  caught('charges more than the price it agreed', (s) => wrap(s, { instruct: async (req: PayoutRequest, k: string) => s.instruct({ ...req, agreedDebit: money((req.agreedDebit?.amount ?? 0n) + 1n, req.agreedDebit!.currency) }, k) }) as never, /instead of the agreed/);
});
