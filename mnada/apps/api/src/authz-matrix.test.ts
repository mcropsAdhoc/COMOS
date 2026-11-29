import { type CryptoKey, SignJWT, generateKeyPair } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { ROLES } from './auth.js';
import { routeTable } from './routes.js';
import { testKeys } from './test-fixtures.js';

/**
 * The authorization audit: every route, against every role that is NOT allowed to use it, and against no credentials at all.
 * The guard runs before any handler or database call, so this needs no database. A route that answers 2xx or 5xx to the wrong caller fails here.
 */
const config = { MNADA_MODE: 'simulator' as const, OIDC_ISSUER: 'https://idp.example.test', OIDC_AUDIENCE: 'mnada', LOG_LEVEL: 'silent' as const };
const fakeDb = { query: async () => ({ rows: [], rowCount: 0 }), connect: async () => { throw new Error('no db'); } } as never;
let priv: CryptoKey; let app: ReturnType<typeof buildApp>;
beforeAll(async () => {
  const k = (await generateKeyPair('RS256')) as { privateKey: CryptoKey; publicKey: CryptoKey }; priv = k.privateKey;
  app = buildApp({ config, db: fakeDb, keys: k.publicKey, fieldKeys: testKeys(), rateLimit: { perMinute: 100_000, anonPerMinute: 100_000 } });
  await app.ready();
});
const tok = (role: string) => new SignJWT({ roles: [role], org: '00000000-0000-4000-8000-000000000001', amr: ['pwd', 'mfa'] }).setProtectedHeader({ alg: 'RS256' }).setSubject(`u-${role}`).setIssuer(config.OIDC_ISSUER).setAudience('mnada').setIssuedAt().setExpirationTime('5m').sign(priv);
const fill = (p: string) => p.replace(/:[A-Za-z]+/g, '00000000-0000-4000-8000-000000000002');
const hit = async (method: string, path: string, token?: string) => app.inject({ method: method as 'GET', url: fill(path), headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'idempotency-key': 'audit-1', 'content-type': 'application/json' }, ...(method === 'GET' ? {} : { payload: '{}' }) });

describe('route authorization matrix', () => {
  const table = () => { const seen = new Set<string>(); return routeTable().filter((r) => { const k = `${r.method} ${r.path}`; if (seen.has(k)) return false; seen.add(k); return true; }); };
  it('knows every route (a new route cannot be added without being audited)', () => {
    expect(table().length).toBeGreaterThanOrEqual(50);
    for (const r of table()) expect(r.path).toMatch(/^\/v1\//);
  });
  it('every route refuses a caller with no credentials, and a garbage token, with 401', async () => {
    const bad: string[] = [];
    for (const r of table()) for (const t of [undefined, 'not.a.token']) { const res = await hit(r.method, r.path, t); if (res.statusCode !== 401) bad.push(`${r.method} ${r.path} answered ${res.statusCode} to ${t ?? 'no token'}`); }
    expect(bad).toEqual([]);
  });
  it('every route refuses every role it does not list with 403, and never answers 2xx or 5xx to the wrong caller', async () => {
    const bad: string[] = [];
    for (const r of table()) {
      const wrong = r.roles.length ? ROLES.filter((x) => !r.roles.includes(x as never)) : [];       // roles: [] means any signed-in role
      for (const role of wrong) { const res = await hit(r.method, r.path, await tok(role)); if (res.statusCode !== 403) bad.push(`${r.method} ${r.path} answered ${res.statusCode} to ${role}`); }
    }
    expect(bad).toEqual([]);
  });
  it('the staff-only and administrator-only surfaces really are closed to business users', async () => {
    const sensitive = table().filter((r) => /\/v1\/(admin|ops|compliance)\//.test(r.path));
    expect(sensitive.length).toBeGreaterThan(25);
    for (const r of sensitive) for (const role of ['business_maker', 'business_approver']) expect((await hit(r.method, r.path, await tok(role))).statusCode, `${r.method} ${r.path} / ${role}`).toBe(403);
  });
  it('every administrator-only write is closed to operations and compliance (two-person control needs administrators)', async () => {
    const adminOnly = table().filter((r) => r.method !== 'GET' && r.roles.length === 1 && r.roles[0] === 'administrator');
    expect(adminOnly.length).toBeGreaterThan(8);
    for (const r of adminOnly) for (const role of ['mnada_operations', 'compliance_officer', 'partner_operator']) expect((await hit(r.method, r.path, await tok(role))).statusCode, `${r.method} ${r.path} / ${role}`).toBe(403);
  });
});
