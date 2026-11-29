import { type CryptoKey, SignJWT, generateKeyPair } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { testKeys } from './test-fixtures.js';

const config = { MNADA_MODE: 'simulator' as const, OIDC_ISSUER: 'https://idp.example.test', OIDC_AUDIENCE: 'mnada', LOG_LEVEL: 'silent' as const };
let priv: CryptoKey; let pub: CryptoKey;
beforeAll(async () => { ({ privateKey: priv, publicKey: pub } = (await generateKeyPair('RS256')) as { privateKey: CryptoKey; publicKey: CryptoKey }); });
const tok = (claims: Record<string, unknown>) =>
  new SignJWT(claims).setProtectedHeader({ alg: 'RS256' }).setSubject('u1').setIssuer(config.OIDC_ISSUER).setAudience('mnada').setExpirationTime('5m').sign(priv);
const fakeDb = (ok: boolean) => ({ query: async () => { if (!ok) throw new Error('down'); return { rows: [] }; } }) as never;

describe('api skeleton', () => {
  it('healthz is public', async () => {
    const app = buildApp({ config, db: fakeDb(true), keys: pub, fieldKeys: testKeys() });
    expect((await app.inject('/healthz')).statusCode).toBe(200);
  });
  it('readyz reports mode, and 503 when the database is down', async () => {
    const up = await buildApp({ config, db: fakeDb(true), keys: pub, fieldKeys: testKeys() }).inject('/readyz');
    expect(up.json()).toEqual({ status: 'ready', mode: 'simulator' });
    const down = await buildApp({ config, db: fakeDb(false), keys: pub, fieldKeys: testKeys() }).inject('/readyz');
    expect(down.statusCode).toBe(503);
    expect(down.json().error.code).toBe('not_ready');
  });
  it('whoami is default-deny without a token', async () => {
    const r = await buildApp({ config, db: fakeDb(true), keys: pub, fieldKeys: testKeys() }).inject('/v1/whoami');
    expect(r.statusCode).toBe(401);
    expect(r.json()).toEqual({ error: { code: 'unauthenticated', message: 'authentication required' } });
  });
  it('whoami refuses a privileged role without MFA, accepts it with MFA', async () => {
    const app = buildApp({ config, db: fakeDb(true), keys: pub, fieldKeys: testKeys() });
    const noMfa = await app.inject({ url: '/v1/whoami', headers: { authorization: `Bearer ${await tok({ roles: ['administrator'] })}` } });
    expect(noMfa.statusCode).toBe(403);
    const mfa = await app.inject({ url: '/v1/whoami', headers: { authorization: `Bearer ${await tok({ roles: ['administrator'], amr: ['mfa'] })}` } });
    expect(mfa.statusCode).toBe(200);
    expect(mfa.json().roles).toEqual(['administrator']);
  });
  it('rejects a malformed authorization header with the standard error format', async () => {
    const r = await buildApp({ config, db: fakeDb(true), keys: pub, fieldKeys: testKeys() }).inject({ url: '/v1/whoami', headers: { authorization: 'Basic abc' } });
    expect(r.statusCode).toBe(401);
    expect(r.json().error.code).toBe('unauthenticated');
  });
});
