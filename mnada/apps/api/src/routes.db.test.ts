import { type CryptoKey, SignJWT, generateKeyPair } from 'jose';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { createTestDb, TEST_DB_URL } from './test-db.js';
import { makeWorld, quoteIt, seedOnce, uniq, type World } from './test-fixtures.js';
import { transitionPayment } from './payments.js';

const config = { MNADA_MODE: 'simulator' as const, OIDC_ISSUER: 'https://idp.example.test', OIDC_AUDIENCE: 'mnada', LOG_LEVEL: 'silent' as const };

describe.skipIf(!TEST_DB_URL)('HTTP API (v1)', () => {
  let db: pg.Pool; let drop: () => Promise<void>; let app: FastifyInstance; let priv: CryptoKey; let w: World; let other: World;
  beforeAll(async () => {
    ({ pool: db, drop } = await createTestDb());
    await seedOnce(db);
    const kp = (await generateKeyPair('RS256')) as { privateKey: CryptoKey; publicKey: CryptoKey };
    priv = kp.privateKey;
    w = await makeWorld(db); other = await makeWorld(db);
    app = buildApp({ config, db, keys: kp.publicKey, fieldKeys: w.keys });
  });
  afterAll(async () => { await app.close(); await drop(); });

  const token = (sub: string, roles: string[], org?: string, mfa = true) =>
    new SignJWT({ roles, ...(org ? { org } : {}), ...(mfa ? { amr: ['pwd', 'mfa'] } : {}) }).setProtectedHeader({ alg: 'RS256' })
      .setSubject(sub).setIssuer(config.OIDC_ISSUER).setAudience('mnada').setExpirationTime('5m').sign(priv);
  const call = async (method: 'GET' | 'POST', url: string, tok: string, body?: unknown, key?: string) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${tok}`, ...(key ? { 'idempotency-key': key } : {}) }, ...(body !== undefined ? { payload: body as object } : {}) });
  const maker = (x: World = w) => token(x.maker.userId, ['business_maker'], x.orgId);
  const approver = (x: World = w) => token(x.approver.userId, ['business_approver'], x.orgId);
  const payBody = (x: World = w, over: Record<string, unknown> = {}) => ({ beneficiaryId: x.beneficiaryId, amount: { amount: '250000', currency: 'UGX' }, sourceCountry: 'UG', destinationCountry: 'KE', rail: 'local_netting', ...over });

  it('lists enabled corridors only (default-deny), with string amounts', async () => {
    const r = await call('GET', '/v1/corridors', await maker());
    expect(r.statusCode).toBe(200);
    expect(r.json().items.map((c: { sourceCountry: string; destinationCountry: string }) => `${c.sourceCountry}${c.destinationCountry}`).sort()).toEqual(['KEUG', 'UGKE']);
    expect(typeof r.json().items[0].maxAmount).toBe('string');
  });

  it('create payment: key required, replay returns the same payment, a different body under the same key conflicts', async () => {
    expect((await call('POST', '/v1/payments', await maker(), payBody())).statusCode).toBe(400);
    const k = uniq('idem');
    const a = await call('POST', '/v1/payments', await maker(), payBody(), k);
    expect(a.statusCode).toBe(201);
    const b = await call('POST', '/v1/payments', await maker(), payBody(), k);
    expect(b.statusCode).toBe(200);
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(b.json().id).toBe(a.json().id);
    const c = await call('POST', '/v1/payments', await maker(), payBody(w, { amount: { amount: '1', currency: 'UGX' } }), k);
    expect(c.statusCode).toBe(409);
    expect(c.json().error.code).toBe('conflict');
  });

  it('validates input with a single error format and refuses floats as amounts', async () => {
    // eslint-disable-next-line no-restricted-syntax -- deliberate float to prove the API refuses it
    const r = await call('POST', '/v1/payments', await maker(), payBody(w, { amount: { amount: 12.5, currency: 'UGX' } }), uniq('i'));
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe('validation_failed');
    const r2 = await call('POST', '/v1/payments', await maker(), payBody(w, { amount: { amount: '12.5', currency: 'UGX' } }), uniq('i'));
    expect(r2.statusCode).toBe(400);
    expect((await call('POST', '/v1/payments', await maker(), payBody(w, { sourceCountry: 'uganda' }), uniq('i'))).json().error.code).toBe('validation_failed');
  });

  it('a stablecoin request is refused with the policy reasons', async () => {
    const r = await call('POST', '/v1/payments', await maker(), payBody(w, { rail: 'stablecoin' }), uniq('i'));
    expect(r.statusCode).toBe(422);
    expect(r.json().error.code).toBe('policy_denied');
    expect(r.json().error.details.reasons.join(' ')).toMatch(/stablecoin feature flag is off/);
  });

  it('maker submits; the maker cannot approve; a different approver can; another org cannot even see it', async () => {
    const created = (await call('POST', '/v1/payments', await maker(), payBody(), uniq('i'))).json();
    expect((await call('POST', `/v1/payments/${created.id}/submit`, await maker(), undefined, uniq('i'))).json().state).toBe('SUBMITTED');
    await transitionPayment(db, { paymentId: created.id, to: 'SCREENING', actor: { id: 'system', role: 'mnada_operations' }, idempotencyKey: uniq('t') });
    await quoteIt(db, created.id);
    expect((await call('POST', `/v1/payments/${created.id}/approve`, await maker(), undefined, uniq('i'))).statusCode).toBe(403);
    expect((await call('GET', `/v1/payments/${created.id}`, await maker(other))).statusCode).toBe(404);
    expect((await call('POST', `/v1/payments/${created.id}/approve`, await approver(other), undefined, uniq('i'))).statusCode).toBe(404);
    const ok = await call('POST', `/v1/payments/${created.id}/approve`, await approver(), undefined, uniq('i'));
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ state: 'APPROVED', approverId: w.approver.userId });
    expect((await call('GET', `/v1/payments/${created.id}`, await approver())).json().state).toBe('APPROVED');
  });

  it('a user who is both maker and approver cannot approve their own payment over HTTP', async () => {
    const created = (await call('POST', '/v1/payments', await maker(), payBody(), uniq('i'))).json();
    await call('POST', `/v1/payments/${created.id}/submit`, await maker(), undefined, uniq('i'));
    await transitionPayment(db, { paymentId: created.id, to: 'SCREENING', actor: { id: 'system', role: 'mnada_operations' }, idempotencyKey: uniq('t') });
    await quoteIt(db, created.id);
    const m = await db.query("INSERT INTO membership (user_id, organisation_id, role) VALUES ($1,$2,'business_approver') RETURNING id", [w.maker.userId, w.orgId]);
    await db.query("INSERT INTO membership_limit (membership_id, currency, amount) VALUES ($1,'UGX',1000000)", [m.rows[0].id]);
    const both = await token(w.maker.userId, ['business_maker', 'business_approver'], w.orgId);
    const r = await call('POST', `/v1/payments/${created.id}/approve`, both, undefined, uniq('i'));
    expect(r.statusCode).toBe(403);
    expect(r.json().error.code).toBe('maker_checker');
  });

  it('only a maker can create payments or beneficiaries; business users cannot touch admin or KYB endpoints', async () => {
    expect((await call('POST', '/v1/payments', await approver(), payBody(), uniq('i'))).statusCode).toBe(403);
    expect((await call('POST', '/v1/organisations/' + w.orgId + '/kyb', await maker(), { status: 'suspended', reason: 'x' }, uniq('i'))).statusCode).toBe(403);
    expect((await call('POST', '/v1/admin/approvals', await maker(), {}, uniq('i'))).statusCode).toBe(403);
  });

  it('privileged roles need MFA: an administrator without it is refused', async () => {
    const body = { country: 'UG', rail: 'stablecoin', reference: 'R', evidenceFile: 'e.pdf', validFrom: '2026-12-01T00:00:00Z', validTo: '2027-12-01T00:00:00Z' };
    expect((await call('POST', '/v1/admin/approvals', await token('admin-1', ['administrator'], undefined, false), body, uniq('i'))).statusCode).toBe(403);
    expect((await call('POST', '/v1/admin/approvals', await token('admin-1', ['administrator']), body, uniq('i'))).statusCode).toBe(201);
  });

  it('two-person approval over HTTP: the entering administrator cannot confirm', async () => {
    const body = { country: 'KE', rail: 'stablecoin', reference: 'R2', evidenceFile: 'e.pdf', validFrom: '2026-12-01T00:00:00Z', validTo: '2027-12-01T00:00:00Z' };
    const entered = await call('POST', '/v1/admin/approvals', await token('admin-a', ['administrator']), body, uniq('i'));
    const id = entered.json().id;
    const self = await call('POST', `/v1/admin/approvals/${id}/confirm`, await token('admin-a', ['administrator']), undefined, uniq('i'));
    expect(self.statusCode).toBe(422);
    const second = await call('POST', `/v1/admin/approvals/${id}/confirm`, await token('admin-b', ['administrator']), undefined, uniq('i'));
    expect(second.statusCode).toBe(200);
  });

  it('beneficiary creation never echoes account details', async () => {
    const r = await call('POST', '/v1/beneficiaries', await maker(), { name: 'Kampala Traders', country: 'UG', payoutMethod: 'mobile_money', accountDetails: { msisdn: '+256700000000' } }, uniq('i'));
    expect(r.statusCode).toBe(201);
    expect(r.body).not.toContain('256700000000');
    expect(r.json().organisationId).toBe(w.orgId); // taken from the token, never from the body
  });

  it('serves an OpenAPI document generated from the route schemas', async () => {
    const r = await app.inject('/v1/openapi.json');
    const doc = r.json();
    expect(doc.openapi).toBe('3.1.0');
    expect(Object.keys(doc.paths)).toEqual(expect.arrayContaining(['/v1/payments', '/v1/payments/{id}/approve', '/v1/admin/approvals', '/v1/corridors']));
    expect(doc.paths['/v1/payments'].post.requestBody.content['application/json'].schema.properties.amount).toBeDefined();
    expect(doc.paths['/v1/payments'].post.parameters.map((p: { name: string }) => p.name)).toContain('Idempotency-Key');
  });
});
