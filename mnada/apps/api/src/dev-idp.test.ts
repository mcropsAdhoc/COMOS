import { createHash, randomBytes } from 'node:crypto';
import { createLocalJWKSet } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { verifyBearer } from './auth.js';
import { buildDevIdp } from './dev-idp.js';

const o = { mode: 'simulator', issuer: 'http://idp.test', audience: 'mnada-api', clientId: 'web', redirectUris: ['http://web.test/auth/callback'] };
const pkce = () => { const verifier = randomBytes(32).toString('base64url'); return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }; };
const form = (o: Record<string, string | string[]>) => new URLSearchParams(Object.entries(o).flatMap(([k, v]) => [v].flat().map((x) => [k, x] as [string, string]))).toString();

describe('development identity provider', () => {
  let idp: Awaited<ReturnType<typeof buildDevIdp>>;
  beforeAll(async () => { idp = await buildDevIdp(o); });
  const authorize = async (p: ReturnType<typeof pkce>, extra: Record<string, string | string[]> = {}, redirect = 'http://web.test/auth/callback') => idp.app.inject({
    method: 'POST', url: '/authorize', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: form({ response_type: 'code', client_id: 'web', redirect_uri: redirect, state: 's1', code_challenge: p.challenge, code_challenge_method: 'S256', sub: 'u1', ...extra }) });
  const codeOf = (loc: string) => new URL(loc).searchParams.get('code')!;
  const token = (code: string, verifier: string, extra: Record<string, string> = {}) => idp.app.inject({ method: 'POST', url: '/token', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: form({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: 'web', redirect_uri: 'http://web.test/auth/callback', ...extra }) });

  it('refuses to exist outside simulator mode (R8)', async () => {
    await expect(buildDevIdp({ ...o, mode: 'testnet' })).rejects.toThrow(/simulator mode only/);
    await expect(buildDevIdp({ ...o, mode: 'live' })).rejects.toThrow();
  });
  it('publishes discovery and keys', async () => {
    const d = (await idp.app.inject('/.well-known/openid-configuration')).json();
    expect(d).toMatchObject({ issuer: 'http://idp.test', code_challenge_methods_supported: ['S256'] });
    expect((await idp.app.inject('/jwks')).json().keys[0]).toMatchObject({ kty: 'RSA', alg: 'RS256' });
  });
  it('runs the authorization-code flow with PKCE and issues a token the API accepts', async () => {
    const p = pkce();
    const a = await authorize(p, { roles: ['business_maker'], org: 'org-1' });
    expect(a.statusCode).toBe(302);
    expect(new URL(a.headers.location as string).searchParams.get('state')).toBe('s1');
    const t = (await token(codeOf(a.headers.location as string), p.verifier)).json();
    expect(t.token_type).toBe('Bearer');
    const principal = await verifyBearer(t.access_token, createLocalJWKSet(idp.jwks), { issuer: o.issuer, audience: o.audience });
    expect(principal).toMatchObject({ userId: 'u1', organisationId: 'org-1', roles: ['business_maker'], mfa: false });
  });
  it('a staff role without the second factor arrives with no privileges; with it, it keeps them', async () => {
    const run = async (mfa: string) => {
      const p = pkce(); const a = await authorize(p, { roles: ['administrator'], mfa });
      const t = (await token(codeOf(a.headers.location as string), p.verifier)).json();
      return verifyBearer(t.access_token, createLocalJWKSet(idp.jwks), { issuer: o.issuer, audience: o.audience });
    };
    expect((await run('')).roles).toEqual([]);
    expect((await run('123456')).roles).toEqual([]);
    expect((await run('000000')).roles).toEqual(['administrator']);
  });
  it('PKCE: a wrong verifier is refused, and a code works once', async () => {
    const p = pkce(); const a = await authorize(p); const code = codeOf(a.headers.location as string);
    expect((await token(code, pkce().verifier)).statusCode).toBe(400);
    expect((await token(code, p.verifier)).statusCode).toBe(400);              // already consumed by the failed attempt
    const b = await authorize(p); const code2 = codeOf(b.headers.location as string);
    expect((await token(code2, p.verifier)).statusCode).toBe(200);
    expect((await token(code2, p.verifier)).statusCode).toBe(400);             // replay
  });
  it('is not an open redirect: unknown redirect URIs and clients get an error page, not a redirect', async () => {
    const p = pkce();
    expect((await authorize(p, {}, 'https://evil.example/cb')).statusCode).toBe(400);
    expect((await idp.app.inject({ url: `/authorize?response_type=code&client_id=web&redirect_uri=${encodeURIComponent('https://evil.example/cb')}&code_challenge=${p.challenge}&code_challenge_method=S256` })).statusCode).toBe(400);
    expect((await idp.app.inject({ url: `/authorize?response_type=code&client_id=other&redirect_uri=${encodeURIComponent('http://web.test/auth/callback')}&code_challenge=${p.challenge}&code_challenge_method=S256` })).statusCode).toBe(400);
    expect((await idp.app.inject({ url: `/authorize?response_type=code&client_id=web&redirect_uri=${encodeURIComponent('http://web.test/auth/callback')}&code_challenge=${p.challenge}&code_challenge_method=plain` })).statusCode).toBe(400);
  });
  it('rejects a token request for a different redirect URI or client, and unknown roles are dropped', async () => {
    const p = pkce(); const a = await authorize(p, { roles: ['root', 'business_approver'] }); const code = codeOf(a.headers.location as string);
    expect((await token(code, p.verifier, { client_id: 'other' })).statusCode).toBe(400);
    const b = await authorize(p, { roles: ['root', 'business_approver'], org: 'o' }); const t = (await token(codeOf(b.headers.location as string), p.verifier)).json();
    expect((await verifyBearer(t.access_token, createLocalJWKSet(idp.jwks), { issuer: o.issuer, audience: o.audience })).roles).toEqual([]);   // approver is privileged and had no MFA; "root" never existed
  });
  it('escapes everything it echoes into the sign-in page', async () => {
    const p = pkce();
    const r = await idp.app.inject({ url: `/authorize?response_type=code&client_id=web&redirect_uri=${encodeURIComponent('http://web.test/auth/callback')}&code_challenge=${p.challenge}&code_challenge_method=S256&state=${encodeURIComponent('"><script>alert(1)</script>')}` });
    expect(r.statusCode).toBe(200);
    expect(r.body).not.toContain('<script>alert(1)</script>');
  });
});
