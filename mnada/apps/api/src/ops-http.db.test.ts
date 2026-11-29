import { type CryptoKey, SignJWT, generateKeyPair } from 'jose';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money } from '@mnada/shared';
import { buildApp } from './app.js';
import { TEST_DB_URL } from './test-db.js';
import { createFlowHarness } from './test-flows.js';
import { makeWorld, type World } from './test-fixtures.js';

const config = { MNADA_MODE: 'simulator' as const, OIDC_ISSUER: 'https://idp.example.test', OIDC_AUDIENCE: 'mnada', LOG_LEVEL: 'silent' as const };

describe.skipIf(!TEST_DB_URL)('operations API: netting, reconciliation, exceptions, statements', () => {
  let h: Awaited<ReturnType<typeof createFlowHarness>>; let app: FastifyInstance; let priv: CryptoKey; let other: World;
  beforeAll(async () => {
    h = await createFlowHarness();
    const kp = (await generateKeyPair('RS256')) as { privateKey: CryptoKey; publicKey: CryptoKey }; priv = kp.privateKey;
    app = buildApp({ config, db: h.db, keys: kp.publicKey, fieldKeys: h.w.keys, settlement: h.d });
    other = await makeWorld(h.db);
  });
  afterAll(async () => { await app.close(); h.restoreRates(); await h.drop(); });

  const token = (sub: string, roles: string[], org?: string) => new SignJWT({ roles, ...(org ? { org } : {}), amr: ['pwd', 'mfa'] }).setProtectedHeader({ alg: 'RS256' })
    .setSubject(sub).setIssuer(config.OIDC_ISSUER).setAudience('mnada').setExpirationTime('5m').sign(priv);
  const call = async (method: 'GET' | 'POST', url: string, tok: string, body?: unknown, key?: string) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${tok}`, ...(key ? { 'idempotency-key': key } : {}) }, ...(body !== undefined ? { payload: body as object } : {}) });
  const opsTok = () => token('ops-1', ['mnada_operations']);

  it('netting runs: operations only, idempotency key required, amounts as strings, and a payment nets once', async () => {
    await h.pay('ugke', 10_000_000n); await h.pay('keug', 45_000_000n);
    expect((await call('POST', '/v1/ops/netting-runs', await opsTok(), {})).statusCode).toBe(400);                        // no key
    expect((await call('POST', '/v1/ops/netting-runs', await token(h.w.maker.userId, ['business_maker'], h.w.orgId), {}, 'k1')).statusCode).toBe(403);
    const r = await call('POST', '/v1/ops/netting-runs', await opsTok(), { windowEnd: new Date(Date.now() + 5000).toISOString() }, 'k2');
    expect(r.statusCode).toBe(201);
    const batch = r.json().batches[0];
    expect(batch).toMatchObject({ offset: '44842500', residual: '54807500', offsetBps: 4500, creditor: 'A', grossAtoB: '44842500', grossBtoA: '99650000', itemCount: 2 });
    expect(typeof batch.positionA).toBe('string');
    const again = await call('POST', '/v1/ops/netting-runs', await opsTok(), {}, 'k3');
    expect(again.json().batches).toEqual([]);
    await h.settleAll();
  });

  it('reconciliation over HTTP reports matches, and an injected unknown line shows up in the exception queue', async () => {
    h.ug.injectStatementLine({ externalRef: 'ghost-http-1', direction: 'in', amount: money(777n, 'UGX'), occurredAt: new Date(), description: 'unknown credit' });
    const body = { adapterKey: 'sim-bank-ug', from: new Date(0).toISOString(), to: new Date(Date.now() + 3_600_000).toISOString() };
    expect((await call('POST', '/v1/ops/reconciliations', await token('x', ['business_maker'], h.w.orgId), body, 'r0')).statusCode).toBe(403);
    const r = await call('POST', '/v1/ops/reconciliations', await token('partner-1', ['partner_operator']), body, 'r1');
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ exceptions: 1, positionBreaks: 1 });
    expect(r.json().matched).toBeGreaterThan(0);
    await call('POST', '/v1/ops/reconciliations', await opsTok(), { ...body, adapterKey: 'sim-bank-ke' }, 'r2');
  });

  it('the exception queue is cursor-paginated, filterable, closed to business users, and resolvable once with a reason', async () => {
    expect((await call('GET', '/v1/ops/exceptions', await token(h.w.maker.userId, ['business_maker'], h.w.orgId))).statusCode).toBe(403);
    const p1 = (await call('GET', '/v1/ops/exceptions?limit=1', await opsTok())).json();
    expect(p1.items).toHaveLength(1); expect(typeof p1.nextCursor).toBe('string');
    const p2 = (await call('GET', `/v1/ops/exceptions?limit=1&cursor=${p1.nextCursor}`, await opsTok())).json();
    expect(p2.items[0].id).not.toBe(p1.items[0].id);
    expect((await call('GET', '/v1/ops/exceptions?cursor=%25%25', await opsTok())).statusCode).toBe(400);
    const unknown = (await call('GET', '/v1/ops/exceptions?kind=unknown_statement_line', await opsTok())).json().items[0];
    expect(unknown.details).toMatchObject({ externalRef: 'ghost-http-1', amount: '777' });
    expect((await call('POST', `/v1/ops/exceptions/${unknown.id}/resolve`, await opsTok(), { resolution: 'x' }, 'x1')).statusCode).toBe(400);
    expect((await call('POST', `/v1/ops/exceptions/${unknown.id}/resolve`, await token('partner-1', ['partner_operator']), { resolution: 'partner confirmed the credit' }, 'x2')).statusCode).toBe(403);
    const ok = await call('POST', `/v1/ops/exceptions/${unknown.id}/resolve`, await token('compliance-1', ['compliance_officer']), { resolution: 'partner confirmed the credit is a refund of fees' }, 'x3');
    expect(ok.statusCode).toBe(200); expect(ok.json().resolvedBy).toBe('compliance-1');
    expect((await call('POST', `/v1/ops/exceptions/${unknown.id}/resolve`, await opsTok(), { resolution: 'trying again later' }, 'x4')).statusCode).toBe(404);
    expect((await call('GET', '/v1/ops/exceptions?kind=unknown_statement_line', await opsTok())).json().items).toEqual([]);
  });

  it('two-person configuration over HTTP: partner accounts and fees need a second administrator', async () => {
    const a1 = await token('admin-a', ['administrator']); const a2 = await token('admin-b', ['administrator']);
    const acct = await call('POST', '/v1/admin/partner-accounts', a1, { adapterKey: 'sim-bank-ke', currency: 'KES', details: { account_number: 'NEW-ACCT-1' } }, 'pa1');
    expect(acct.statusCode).toBe(201); expect(acct.json().status).toBe('awaiting_confirmation'); expect(acct.body).not.toContain('NEW-ACCT-1');
    expect((await call('POST', `/v1/admin/partner-accounts/${acct.json().id}/confirm`, a1, undefined, 'pa2')).statusCode).toBe(422);   // same person
    expect((await call('POST', `/v1/admin/partner-accounts/${acct.json().id}/confirm`, a2, undefined, 'pa3')).statusCode).toBe(200);
    const fee = await call('POST', '/v1/admin/fees', a1, { bps: 20, sourceCountry: 'KE', destinationCountry: 'RW', validFrom: new Date().toISOString() }, 'f1');
    expect(fee.statusCode).toBe(201);
    expect((await call('POST', `/v1/admin/fees/${fee.json().id}/confirm`, a1, undefined, 'f2')).statusCode).toBe(422);
    expect((await call('POST', `/v1/admin/fees/${fee.json().id}/confirm`, a2, undefined, 'f3')).statusCode).toBe(200);
    expect((await call('POST', '/v1/admin/fees', a1, { bps: 20, sourceCountry: 'KE', validFrom: new Date().toISOString() }, 'f4')).statusCode).toBe(400);   // one country is not a corridor
    expect((await call('POST', '/v1/admin/fees', await opsTok(), { bps: 1, validFrom: new Date().toISOString() }, 'f5')).statusCode).toBe(403);
  });

  it('statements: each organisation sees only its own payments, with fees, cursor-paginated', async () => {
    await h.pay('ugke', 10_000_000n); await h.pay('ugke', 10_000_000n);
    const mine = (await call('GET', '/v1/statements?limit=2', await token(h.w.maker.userId, ['business_maker'], h.w.orgId))).json();
    expect(mine.items).toHaveLength(2); expect(typeof mine.nextCursor).toBe('string');
    const page2 = (await call('GET', `/v1/statements?limit=2&cursor=${mine.nextCursor}`, await token(h.w.maker.userId, ['business_maker'], h.w.orgId))).json();
    expect(page2.items.every((x: { paymentId: string }) => !mine.items.some((y: { paymentId: string }) => y.paymentId === x.paymentId))).toBe(true);
    expect(mine.items[0]).toMatchObject({ state: expect.stringMatching(/RECONCILED|PAID/), fee: expect.stringMatching(/^\d+$/), amount: { currency: expect.stringMatching(/UGX|KES/) } });
    const theirs = (await call('GET', '/v1/statements', await token(other.maker.userId, ['business_maker'], other.orgId))).json();
    expect(theirs.items).toEqual([]);                                                                                   // the other organisation has none of ours
    expect((await call('GET', '/v1/statements', await opsTok())).statusCode).toBe(403);                                  // statements are the customer's view
  });
});
