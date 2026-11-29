import { HttpPartnerAdapter, PartnerProtocolError } from '@mnada/adapters';
import { money } from '@mnada/shared';
import { type FakePartnerServer, SimulatedPartner, startFakePartnerServer } from '@mnada/simulators';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CHECKS, LIQUIDITY_CHECKS, runConformance, runLiquidityConformance, runStablecoinConformance, STABLECOIN_CHECKS } from './conformance.js';

const SECRET = 'a-long-shared-secret-for-tests-only';
describe('the HTTP partner adapter, over a real connection to a fake partner', () => {
  let sim: SimulatedPartner; let srv: FakePartnerServer; let adapter: HttpPartnerAdapter;
  const make = (over: Partial<ConstructorParameters<typeof HttpPartnerAdapter>[0]> = {}) => new HttpPartnerAdapter({ adapterKey: 'http-sim', baseUrl: srv.url, secret: SECRET, currencies: ['UGX', 'KES'], allowInsecureLocalhost: true, timeoutMs: 1500, readRetries: 1, ...over });
  beforeAll(async () => {
    sim = new SimulatedPartner('http-sim', SECRET); sim.setSettlementRate('UGX', 'KES', '0.1');
    srv = await startFakePartnerServer(sim, SECRET); adapter = make();
  });
  afterAll(async () => { await srv.close(); });

  it('passes every conformance check, including a lost answer before and after the partner acted', async () => {
    const r = await runConformance({ key: 'http-sim', adapter, currency: 'UGX', driver: {
      async buyerPays(ref, amount) { sim.buyerPays(ref, amount); }, async settleAll() { sim.settleAll(); }, async webhooks() { return sim.drainWebhooks(); },
      forgeWebhook: () => sim.forge({ eventId: 'x', type: 'payout.succeeded', externalRef: 'y', occurredAt: new Date().toISOString(), sequence: 1 }),
      loseNextResponse(when) { sim.next(when === 'before' ? 'timeout_before' : 'timeout_after'); },
    } });
    expect(r.results.filter((x) => !x.ok)).toEqual([]); expect(r.results).toHaveLength(CHECKS.length);
  });

  const req = (id: string) => ({ paymentId: id, amount: money(1_000_000n, 'UGX'), reference: 'R', originator: { name: 'A', country: 'UG', registrationNumber: '1' },
    beneficiary: { name: 'B', country: 'KE', payoutMethod: 'bank' as const, accountDetails: { account_number: '1' } } });

  it('never retries a write: a 503 on an instruction is thrown as UNKNOWN after exactly one call', async () => {
    const before = srv.hits['POST /v1/payouts'] ?? 0; srv.failNext(503);
    await expect(adapter.instruct(req('p-503'), 'k-503')).rejects.toBeInstanceOf(PartnerProtocolError);
    expect((srv.hits['POST /v1/payouts'] ?? 0) - before).toBe(1);
  });
  it('retries a read, and gives up after the configured number', async () => {
    const before = srv.hits['GET /v1/transfers/status'] ?? 0; srv.failNext(503);
    expect((await adapter.status({ idempotencyKey: 'never' })).kind).toBe('not_found');        // first call fails, the retry answers
    expect((srv.hits['GET /v1/transfers/status'] ?? 0) - before).toBe(2);
  });
  it('does not believe a response whose signature is wrong', async () => {
    srv.corruptNextSignature();
    await expect(adapter.instruct(req('p-sig'), 'k-sig')).rejects.toThrow(/signature/);
  });
  it('treats a slow partner as unknown, not as failed', async () => {
    srv.delayNext(3000);
    await expect(adapter.instruct(req('p-slow'), 'k-slow')).rejects.toThrow();
    sim.settleAll();
    expect((await adapter.status({ idempotencyKey: 'k-slow' })).kind).toMatch(/pending|succeeded/);   // it did act: asking by our key finds out
  });
  it('a clear refusal is a rejection (the only case where nothing was done)', async () => {
    sim.next('reject');
    expect(await adapter.instruct(req('p-rej'), 'k-rej')).toEqual({ kind: 'rejected', reason: 'simulated rejection' });
  });
  it('refuses a partner that is not https, a short secret, a wrong secret, and amounts that are not digit strings', async () => {
    expect(() => new HttpPartnerAdapter({ adapterKey: 'x', baseUrl: 'http://partner.example', secret: SECRET, currencies: ['UGX'] })).toThrow(/https/);
    expect(() => new HttpPartnerAdapter({ adapterKey: 'x', baseUrl: 'http://127.0.0.1:1', secret: SECRET, currencies: ['UGX'] })).toThrow(/https/);   // localhost needs the explicit test flag
    expect(() => make({ secret: 'short' })).toThrow(/too short/);
    await expect(make({ secret: 'a-different-secret-entirely-xx' }).instruct(req('p-wrong'), 'k-wrong')).rejects.toThrow();   // the partner answers 401, signed with its secret: not believed
    const bad = new HttpPartnerAdapter({ adapterKey: 'x', baseUrl: srv.url, secret: SECRET, currencies: ['UGX'], allowInsecureLocalhost: true, fetch: async () => new Response('x') });
    await expect(bad.status({ idempotencyKey: 'k' })).rejects.toThrow();
  });
  it('reads amounts as exact digit strings: a float or a negative is a protocol error', async () => {
    const { createHmac } = await import('node:crypto');
    const fake = (body: object): typeof fetch => async () => { const raw = JSON.stringify(body); return new Response(raw, { status: 200, headers: { 'x-mnada-signature': createHmac('sha256', SECRET).update(raw).digest('hex') } }); };
    const a = (amount: unknown) => new HttpPartnerAdapter({ adapterKey: 'x', baseUrl: srv.url, secret: SECRET, currencies: ['UGX'], allowInsecureLocalhost: true, fetch: fake({ state: 'succeeded', external_ref: 'r', amount: { amount, currency: 'UGX' } }) });
    expect((await a('1000').status({ idempotencyKey: 'k' })).kind).toBe('succeeded');
    for (const bad of [1000, '10.5', '-5', '1e3', '']) await expect(a(bad).status({ idempotencyKey: 'k' })).rejects.toThrow(/valid amount/);
  });
});

describe('the HTTP adapter also carries the stablecoin leg and the auction, over a real connection', () => {
  let sim: SimulatedPartner; let srv: FakePartnerServer;
  beforeAll(async () => { sim = new SimulatedPartner('http-sc', SECRET).enableStablecoin('TESTUSD').enableLiquidity(10); sim.setSettlementRate('UGX', 'KES', '0.1'); srv = await startFakePartnerServer(sim, SECRET); });
  afterAll(async () => { await srv.close(); });
  const adapter = () => new HttpPartnerAdapter({ adapterKey: 'http-sc', baseUrl: srv.url, secret: SECRET, currencies: ['UGX', 'KES'], rails: ['bank', 'stablecoin'], tokens: ['TESTUSD'], allowInsecureLocalhost: true, timeoutMs: 1500, readRetries: 0 });

  it('passes every stablecoin conformance check: quote, cancel (never "cancelled" for a paid transfer), a held transfer, a chain failure', async () => {
    const r = await runStablecoinConformance({ key: 'http-sc', adapter: adapter(), token: 'TESTUSD', debitCurrency: 'UGX', creditCurrency: 'KES',
      driver: { async settleAll() { sim.settleAll(); }, holdNextBeforeBroadcast() { sim.nextChain('held'); }, failNextOnChain() { sim.nextChain('chain_failed'); } } });
    expect(r.results.filter((x) => !x.ok)).toEqual([]); expect(r.results).toHaveLength(STABLECOIN_CHECKS.length);
  });
  it('passes every liquidity-provider conformance check: bids, declines, executes at exactly the agreed debit', async () => {
    const r = await runLiquidityConformance({ key: 'http-sc', adapter: adapter(), debitCurrency: 'UGX', creditCurrency: 'KES', driver: { async settleAll() { sim.settleAll(); }, declineNextBid() { sim.declineNextBid(); } } });
    expect(r.results.filter((x) => !x.ok)).toEqual([]); expect(r.results).toHaveLength(LIQUIDITY_CHECKS.length);
  });
  it('a cancel that gets no clear answer is thrown as unknown, never read as "cancelled"', async () => {
    srv.failNext(503);
    await expect(adapter().cancel('some-key')).rejects.toThrow(PartnerProtocolError);
  });
  it('a plain-http partner host is allowed only when named explicitly (a compose service), never otherwise', () => {
    const mk = (over: object) => new HttpPartnerAdapter({ adapterKey: 'x', baseUrl: 'http://mock-partners:4101', secret: SECRET, currencies: ['UGX'], ...over });
    expect(() => mk({})).toThrow(/https/); expect(() => mk({ allowInsecureHosts: ['mock-partners'] })).not.toThrow(); expect(() => mk({ allowInsecureHosts: ['other-host'] })).toThrow(/https/);
  });
});
