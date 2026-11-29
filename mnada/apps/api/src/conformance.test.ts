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
