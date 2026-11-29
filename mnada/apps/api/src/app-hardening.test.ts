import { type CryptoKey, SignJWT, generateKeyPair } from 'jose';
import { Writable } from 'node:stream';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { testKeys } from './test-fixtures.js';

const config = { MNADA_MODE: 'simulator' as const, OIDC_ISSUER: 'https://idp.example.test', OIDC_AUDIENCE: 'mnada', LOG_LEVEL: 'info' as const };
const fakeDb = { query: async () => ({ rows: [] }), connect: async () => { throw new Error('no db in this test'); } } as never;
let priv: CryptoKey; let pub: CryptoKey;
beforeAll(async () => { ({ privateKey: priv, publicKey: pub } = (await generateKeyPair('RS256')) as { privateKey: CryptoKey; publicKey: CryptoKey }); });
const tok = (sub: string, roles: string[], org?: string) => new SignJWT({ roles, ...(org ? { org } : {}), amr: ['pwd', 'mfa'] }).setProtectedHeader({ alg: 'RS256' }).setSubject(sub).setIssuer(config.OIDC_ISSUER).setAudience('mnada').setExpirationTime('5m').sign(priv);
const make = (over: Partial<Parameters<typeof buildApp>[0]> = {}) => buildApp({ config: { ...config, LOG_LEVEL: 'silent' }, db: fakeDb, keys: pub, fieldKeys: testKeys(), ...over });

describe('API hardening', () => {
  it('sends security headers on every response, never caches /v1, and has no CORS', async () => {
    const app = make();
    const r = await app.inject({ url: '/v1/whoami', headers: { origin: 'https://evil.example', authorization: `Bearer ${await tok('u', ['business_maker'], 'o1')}` } });
    expect(r.headers).toMatchObject({ 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store', 'cross-origin-resource-policy': 'same-origin' });
    expect(r.headers['content-security-policy']).toContain("default-src 'none'");
    expect(r.headers['access-control-allow-origin']).toBeUndefined();
    expect((await app.inject({ method: 'OPTIONS', url: '/v1/whoami', headers: { origin: 'https://evil.example', 'access-control-request-method': 'GET' } })).headers['access-control-allow-origin']).toBeUndefined();
    expect((await make({ hsts: true }).inject('/healthz')).headers['strict-transport-security']).toContain('max-age=');
  });

  it('gives every response a request id: a sensible caller-supplied one is kept, a hostile one is replaced', async () => {
    const app = make();
    expect((await app.inject({ url: '/healthz', headers: { 'x-request-id': 'req-abc12345' } })).headers['x-request-id']).toBe('req-abc12345');
    const hostile = (await app.inject({ url: '/healthz', headers: { 'x-request-id': 'x\r\nSet-Cookie: a=b' } })).headers['x-request-id'] as string;
    expect(hostile).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('refuses an oversized body before parsing it', async () => {
    const r = await make().inject({ method: 'POST', url: '/v1/payments', headers: { 'content-type': 'application/json', authorization: `Bearer ${await tok('u', ['business_maker'], 'o1')}`, 'idempotency-key': 'k' }, payload: JSON.stringify({ pad: 'x'.repeat(300 * 1024) }) });
    expect(r.statusCode).toBe(413);
    expect(r.json().error.code).toBe('bad_request');
  });

  it('treats an empty body with a JSON content type as no body, and still refuses malformed JSON', async () => {
    const app = make(); const h = { 'content-type': 'application/json', authorization: `Bearer ${await tok('u', ['business_maker'], 'o1')}`, 'idempotency-key': 'k' };
    expect((await app.inject({ method: 'GET', url: '/v1/whoami', headers: h })).statusCode).toBe(200);
    const empty = await app.inject({ method: 'POST', url: '/v1/payments/3f2a7c1e-0000-4000-8000-000000000000/submit', headers: h, payload: '' });
    expect(empty.statusCode).not.toBe(400);                                               // it got past parsing (and then fails for reasons of its own: no database here)
    const bad = await app.inject({ method: 'POST', url: '/v1/payments', headers: h, payload: '{"amount": ' });
    expect(bad.statusCode).toBe(400); expect(bad.json().error.message).toMatch(/not valid JSON/);
  });

  describe('rate limits', () => {
    it('are per organisation, however many users it has, with a Retry-After the caller can use', async () => {
      let t = 0; const app = make({ rateLimit: { perMinute: 5, anonPerMinute: 2, now: () => t } });
      const a = await tok('alice', ['business_maker'], 'org-1'); const b = await tok('bob', ['business_approver'], 'org-1'); const other = await tok('carol', ['business_maker'], 'org-2');
      const statuses: number[] = [];
      for (let i = 0; i < 4; i++) statuses.push((await app.inject({ url: '/v1/whoami', headers: { authorization: `Bearer ${a}` } })).statusCode);
      statuses.push((await app.inject({ url: '/v1/whoami', headers: { authorization: `Bearer ${b}` } })).statusCode);          // the 5th request, from a different user of the same organisation
      expect(statuses).toEqual([200, 200, 200, 200, 200]);
      const limited = await app.inject({ url: '/v1/whoami', headers: { authorization: `Bearer ${a}` } });
      expect(limited.statusCode).toBe(429);
      expect(limited.json().error.code).toBe('rate_limited');
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      expect((await app.inject({ url: '/v1/whoami', headers: { authorization: `Bearer ${other}` } })).statusCode).toBe(200);   // another organisation is unaffected
      t += 60_000;
      expect((await app.inject({ url: '/v1/whoami', headers: { authorization: `Bearer ${a}` } })).statusCode).toBe(200);        // and it recovers
    });
    it('callers without a valid token are limited by address, and a flood of bad tokens cannot lock out good ones', async () => {
      const app = make({ rateLimit: { perMinute: 100, anonPerMinute: 3, now: () => 0 } });
      const codes: number[] = [];
      for (let i = 0; i < 5; i++) codes.push((await app.inject({ url: '/v1/whoami' })).statusCode);
      expect(codes).toEqual([401, 401, 401, 429, 429]);
      const bad: number[] = [];
      for (let i = 0; i < 5; i++) bad.push((await app.inject({ url: '/v1/whoami', headers: { authorization: 'Bearer garbage' } })).statusCode);
      expect(bad.at(-1)).toBe(429);
      expect((await app.inject({ url: '/v1/whoami', headers: { authorization: `Bearer ${await tok('good', ['business_maker'], 'org-9')}` } })).statusCode).toBe(200);
    });
    it('never limit health probes, so a busy system is not restarted by its own load balancer', async () => {
      const app = make({ rateLimit: { perMinute: 1, anonPerMinute: 1, now: () => 0 } });
      for (let i = 0; i < 20; i++) expect((await app.inject('/healthz')).statusCode).toBe(200);
    });
    it('cannot be dodged by choosing your own address: X-Forwarded-For is ignored unless a trusted proxy is configured', async () => {
      const app = make({ rateLimit: { perMinute: 100, anonPerMinute: 2, now: () => 0 } });
      const codes: number[] = [];
      for (let i = 0; i < 4; i++) codes.push((await app.inject({ url: '/v1/whoami', headers: { 'x-forwarded-for': `10.0.0.${i}` } })).statusCode);
      expect(codes).toEqual([401, 401, 429, 429]);
    });
  });

  it('never writes secrets or personal data to the log: tokens, signatures, bodies, query strings', async () => {
    const lines: string[] = [];
    const stream = new Writable({ write(chunk, _e, cb) { lines.push(String(chunk)); cb(); } });
    const app = buildApp({ config, db: fakeDb, keys: pub, fieldKeys: testKeys(), logStream: stream });
    const good = await tok('u-1', ['business_maker'], 'o-1');
    await app.inject({ method: 'POST', url: '/v1/beneficiaries?token=SECRETQUERY', headers: { 'content-type': 'application/json', authorization: `Bearer ${good}`, 'idempotency-key': 'k', 'x-mnada-signature': 'SIGSECRET' }, payload: { name: 'N', country: 'KE', payoutMethod: 'bank', accountDetails: { account_number: 'ACCT-9876543210' } } });
    await app.inject({ url: '/v1/whoami', headers: { authorization: 'Bearer bad.token.value', cookie: 'mnada_session=COOKIESECRET' } });
    const log = lines.join('');
    expect(log.length).toBeGreaterThan(100);
    for (const secret of [good, 'bad.token.value', 'SIGSECRET', 'SECRETQUERY', 'COOKIESECRET', 'ACCT-9876543210']) expect(log, `log contains ${secret.slice(0, 12)}…`).not.toContain(secret);
  });
});
