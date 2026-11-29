import { generateKeyPair } from 'jose';
import { type MockHost, startMockPartnerHost } from '@mnada/simulators';
import { money } from '@mnada/shared';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { getBatch, runNetting, settleResiduals } from './netting.js';
import { HttpRegistry, parseEndpoints } from './partner-registry.js';
import { processBatch } from './outbox.js';
import { approvePayment, createPayment, getPayment, transitionPaymentAs } from './payments.js';
import { advance, advanceUntilStable, sweep, type SettlementDeps } from './settlement.js';
import { TEST_DB_URL } from './test-db.js';
import { createFlowHarness } from './test-flows.js';
import { testKeys } from './test-fixtures.js';

/**
 * The whole money path with no in-process simulator: the engine talks HTTP, signed, to two MOCK partner hosts; the hosts push signed events back to
 * the API. It proves how Mnada behaves toward a partner that follows the reference protocol. It proves nothing about any real partner.
 */
describe.skipIf(!TEST_DB_URL)('the engine against mock partners over the network', () => {
  let h: Awaited<ReturnType<typeof createFlowHarness>>; let db: pg.Pool; let d: SettlementDeps; let ug: MockHost; let ke: MockHost; let app: ReturnType<typeof buildApp>; let running = true; let loop: Promise<void>;
  beforeAll(async () => {
    h = await createFlowHarness(); db = h.db;
    const { publicKey } = await generateKeyPair('RS256');
    ug = await startMockPartnerHost({ adapterKey: 'sim-bank-ug', secret: 'mock-secret-sim-bank-ug', autoSettleSeconds: 1 });
    ke = await startMockPartnerHost({ adapterKey: 'sim-bank-ke', secret: 'mock-secret-sim-bank-ke', autoSettleSeconds: 1 });
    for (const host of [ug, ke]) { host.sim.setSettlementRate('UGX', 'KES', '0.1'); host.sim.setSettlementRate('KES', 'UGX', '10'); }
    const env = { S_UG: 'mock-secret-sim-bank-ug', S_KE: 'mock-secret-sim-bank-ke' };
    const ep = (url: string, secretEnv: string) => ({ url, secretEnv, currencies: ['UGX', 'KES'], rails: ['bank'] });
    d = { ...h.d, adapters: new HttpRegistry(parseEndpoints(JSON.stringify({ 'sim-bank-ug': ep(ug.url, 'S_UG'), 'sim-bank-ke': ep(ke.url, 'S_KE') }), env, ['127.0.0.1'])) };
    app = buildApp({ config: { MNADA_MODE: 'simulator', OIDC_ISSUER: 'https://idp.example.test', OIDC_AUDIENCE: 'mnada', LOG_LEVEL: 'silent' }, db, keys: publicKey, fieldKeys: testKeys(), settlement: d });
    const apiUrl = await app.listen({ port: 0, host: '127.0.0.1' });
    ug.setApiUrl(apiUrl); ke.setApiUrl(apiUrl);                                      // the partners now report to the API, signed
    // the worker, in this process
    loop = (async () => { let last = 0; while (running) { try { await processBatch(db, { 'payment.state_changed': async (m) => { await advance(d, String(m.payload.paymentId)); } }); if (Date.now() - last > 700) { await sweep(d); await settleResiduals(d); last = Date.now(); } } catch { /* next pass */ } await new Promise((r) => setTimeout(r, 120)); } })();
  });
  afterAll(async () => { running = false; await loop; await app.close(); await ug.close(); await ke.close(); h.restoreRates(); await h.drop(); });
  const until = async (fn: () => Promise<boolean>, ms = 30_000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return; await new Promise((r) => setTimeout(r, 200)); } throw new Error('timed out waiting'); };

  it('a Uganda to Kenya payment goes from draft to PAID, the payout is sent exactly once, and the books stay healthy', async () => {
    const p = await createPayment(db, { principal: h.w.maker, organisationId: h.w.orgId, beneficiaryId: h.w.beneficiaryId, amount: money(10_000_000n, 'UGX'), sourceCountry: 'UG', destinationCountry: 'KE', rail: 'local_netting', idempotencyKey: 'net-1' }).then((r) => r.value);
    await transitionPaymentAs(db, h.w.maker, { paymentId: p.id, to: 'SUBMITTED', idempotencyKey: `s-${p.id}` });
    expect((await advanceUntilStable(d, p.id)).state).toBe('QUOTED');
    await approvePayment(db, h.w.approver, { paymentId: p.id, idempotencyKey: `a-${p.id}` });
    expect((await advanceUntilStable(d, p.id)).state).toBe('AWAITING_FUNDS');
    // the buyer uses the mock bank screen
    const page = await (await fetch(`${ug.url}/_mock/`)).text(); expect(page).toContain('MOCK partner'); expect(page).toContain('Simulate payment');
    const col = ug.sim.pendingCollections()[0]!;
    const r = await fetch(`${ug.url}/_mock/buyer-pays`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ ref: col.externalRef, amount: col.amount.amount.toString() }), redirect: 'manual' });
    expect(r.status).toBe(303);
    await until(async () => (await getPayment(db, p.id)).state === 'PAID');
    expect(ke.sim.moved.payout).toBe(1); expect(ke.sim.calls.payout).toBe(1);             // one instruction, one payout, over HTTP
    const log = JSON.parse(await (await fetch(`${ug.url}/_mock/state`)).text()) as { history: string[] }; expect(log.history.some((x) => /collection\.received.*API answered 2\d\d/.test(x))).toBe(true);
    await h.healthy();
  });
  it('netting over the wire: the residual transfer is sent, completed by the mock partner, and the batch settles', async () => {
    const [b] = await runNetting(d, { windowEnd: new Date(Date.now() + 5000), actor: { id: 'ops-1' } });
    expect(b).toMatchObject({ offset: 0n, creditor: 'A' });
    await until(async () => (await getBatch(db, b!.id))!.state === 'settled');
    expect(ug.sim.moved.residual).toBe(1);
    await h.healthy();
  });
});
