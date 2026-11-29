import { type CryptoKey, SignJWT, generateKeyPair } from 'jose';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money } from '@mnada/shared';
import { ScreeningSimulator, SimulatedRegistry } from '@mnada/simulators';
import { buildApp } from './app.js';
import { claim, ack, processBatch } from './outbox.js';
import { approvePayment, createPayment, getPayment, transitionPaymentAs } from './payments.js';
import { advance, type SettlementDeps } from './settlement.js';
import { createTestDb, TEST_DB_URL } from './test-db.js';
import { fxSim, makeWorld, seedOnce, type World } from './test-fixtures.js';

const config = { MNADA_MODE: 'simulator' as const, OIDC_ISSUER: 'https://idp.example.test', OIDC_AUDIENCE: 'mnada', LOG_LEVEL: 'silent' as const };

describe.skipIf(!TEST_DB_URL)('settlement over HTTP and through the outbox worker', () => {
  let db: pg.Pool; let drop: () => Promise<void>; let app: FastifyInstance; let priv: CryptoKey; let w: World; let other: World; let d: SettlementDeps; let reg: SimulatedRegistry;
  beforeAll(async () => {
    ({ pool: db, drop } = await createTestDb()); await seedOnce(db);
    const kp = (await generateKeyPair('RS256')) as { privateKey: CryptoKey; publicKey: CryptoKey }; priv = kp.privateKey;
    w = await makeWorld(db); other = await makeWorld(db);
    reg = new SimulatedRegistry(); fxSim.clock = () => new Date();
    d = { db, adapters: reg, fx: fxSim, screening: new ScreeningSimulator(), fieldKeys: w.keys };
    app = buildApp({ config, db, keys: kp.publicKey, fieldKeys: w.keys, settlement: d });
  });
  afterAll(async () => { await app.close(); await drop(); });

  const token = (sub: string, roles: string[], org?: string) =>
    new SignJWT({ roles, ...(org ? { org } : {}), amr: ['pwd', 'mfa'] }).setProtectedHeader({ alg: 'RS256' }).setSubject(sub)
      .setIssuer(config.OIDC_ISSUER).setAudience('mnada').setExpirationTime('5m').sign(priv);
  const newPayment = async () => (await createPayment(db, { principal: w.maker, organisationId: w.orgId, beneficiaryId: w.beneficiaryId, amount: money(1_000_000n, 'UGX'),
    sourceCountry: 'UG', destinationCountry: 'KE', rail: 'local_netting', idempotencyKey: `k-${Math.random()}` })).value;

  it('the outbox worker drives a payment through every system step on its own', async () => {
    const p = await newPayment();
    await transitionPaymentAs(db, w.maker, { paymentId: p.id, to: 'SUBMITTED', idempotencyKey: `s-${p.id}` });
    const handlers = { 'payment.state_changed': async (m: { payload: Record<string, unknown> }) => { await advance(d, String(m.payload.paymentId)); } };
    for (let i = 0; i < 10; i++) await processBatch(db, handlers);              // each state change enqueues the next step
    expect((await getPayment(db, p.id)).state).toBe('QUOTED');                  // stops where a human must act
    await approvePayment(db, w.approver, { paymentId: p.id, idempotencyKey: `a-${p.id}` });
    for (let i = 0; i < 10; i++) await processBatch(db, handlers);
    expect((await getPayment(db, p.id)).state).toBe('AWAITING_FUNDS');
    // delivering the same message again (at-least-once) changes nothing
    const again = await db.query("INSERT INTO outbox (topic, payload, dedupe_key) VALUES ('payment.state_changed', $1, $2) RETURNING id", [JSON.stringify({ paymentId: p.id }), `replay-${p.id}`]);
    expect(again.rowCount).toBe(1);
    await processBatch(db, handlers); await processBatch(db, handlers);
    expect((await getPayment(db, p.id)).state).toBe('AWAITING_FUNDS');
    expect(reg.get('sim-bank-ug').calls.collection).toBe(1);
    for (const m of await claim(db, { limit: 100 })) await ack(db, m.id);
  });

  it('webhook endpoint: a signed event is accepted once, duplicates are acknowledged, a forged one is refused', async () => {
    const p = await newPayment();
    await transitionPaymentAs(db, w.maker, { paymentId: p.id, to: 'SUBMITTED', idempotencyKey: `s-${p.id}` });
    await advance(d, p.id); await advance(d, p.id);
    await approvePayment(db, w.approver, { paymentId: p.id, idempotencyKey: `a-${p.id}` });
    await advance(d, p.id);
    const ug = reg.get('sim-bank-ug');
    ug.buyerPays(ug.refFor(`collection:${p.id}`)!, money(1_000_000n, 'UGX'), 2);
    const [first, second] = ug.drainWebhooks();
    const post = (wh: { headers: Record<string, string>; body: Uint8Array }) => app.inject({ method: 'POST', url: '/v1/webhooks/sim-bank-ug', headers: { ...wh.headers, 'content-type': 'application/json' }, payload: Buffer.from(wh.body) });
    expect((await post(first!)).json()).toEqual({ status: 'applied' });
    expect((await post(second!)).json()).toEqual({ status: 'duplicate' });
    expect((await getPayment(db, p.id)).state).toBe('FUNDED');
    const bad = await post(ug.forge({ eventId: 'x', type: 'collection.received', externalRef: 'y', occurredAt: new Date().toISOString(), sequence: 1 }));
    expect(bad.statusCode).toBe(401);
    expect(bad.json().error.code).toBe('unauthenticated');
  });

  it('the payment view includes its quote for the owner, and nothing for another organisation', async () => {
    const p = await newPayment();
    await transitionPaymentAs(db, w.maker, { paymentId: p.id, to: 'SUBMITTED', idempotencyKey: `s-${p.id}` });
    await advance(d, p.id); await advance(d, p.id);
    const mine = await app.inject({ url: `/v1/payments/${p.id}`, headers: { authorization: `Bearer ${await token(w.maker.userId, ['business_maker'], w.orgId)}` } });
    expect(mine.statusCode).toBe(200);
    expect(mine.json().quote).toMatchObject({ source: { amount: '1000000', currency: 'UGX' }, fee: { amount: '3500', bps: 35 }, destination: { amount: '3437925', currency: 'KES' }, rail: 'local_netting' });
    expect(typeof mine.json().quote.expiresAt).toBe('string');
    const theirs = await app.inject({ url: `/v1/payments/${p.id}`, headers: { authorization: `Bearer ${await token(other.maker.userId, ['business_maker'], other.orgId)}` } });
    expect(theirs.statusCode).toBe(404);
    expect(theirs.body).not.toContain('3437925');
  });
});
