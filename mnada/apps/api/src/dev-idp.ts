import { createHash, randomBytes } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose';
import { ROLES } from './auth.js';

/**
 * A minimal OpenID Connect provider for development and tests ONLY. It lets the portal run a real authorization-code flow with
 * PKCE, and it enforces the one rule the API relies on: a privileged role is only asserted with an MFA step (`amr` contains
 * "mfa"). It accepts any subject, so it must never exist outside simulator mode (R8): construction refuses otherwise.
 */
export interface DevIdpOptions {
  mode: string;
  issuer: string;          // the public URL of this provider
  audience: string;        // what the API expects in `aud`
  clientId: string;
  redirectUris: readonly string[];
  /** The simulated second factor. Real MFA is the identity provider's job; this stands in for it. */
  mfaCode?: string;
  tokenTtlSeconds?: number;
}

interface PendingCode { sub: string; roles: string[]; org: string | null; mfa: boolean; challenge: string; redirectUri: string; clientId: string; expires: number }

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const b64url = (b: Buffer) => b.toString('base64url');

export async function buildDevIdp(opts: DevIdpOptions): Promise<{ app: FastifyInstance; jwks: { keys: JWK[] } }> {
  if (opts.mode !== 'simulator') throw new Error('the development identity provider runs in simulator mode only (R8)');
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'dev-1', alg: 'RS256', use: 'sig' };
  const jwks = { keys: [jwk] };
  const mfaCode = opts.mfaCode ?? '000000';
  const ttl = opts.tokenTtlSeconds ?? 900;
  const codes = new Map<string, PendingCode>();

  const app = Fastify({ logger: false });
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_r, body, done) => done(null, Object.fromEntries(new URLSearchParams(body as string))));

  app.get('/.well-known/openid-configuration', async () => ({
    issuer: opts.issuer, authorization_endpoint: `${opts.issuer}/authorize`, token_endpoint: `${opts.issuer}/token`, jwks_uri: `${opts.issuer}/jwks`,
    response_types_supported: ['code'], grant_types_supported: ['authorization_code'], code_challenge_methods_supported: ['S256'], id_token_signing_alg_values_supported: ['RS256'], subject_types_supported: ['public'],
  }));
  app.get('/jwks', async () => jwks);

  /** Redirect URIs must match exactly; anything else is an error page, never a redirect (no open redirect). */
  const validClient = (q: Record<string, string | undefined>) => q.client_id === opts.clientId && !!q.redirect_uri && opts.redirectUris.includes(q.redirect_uri)
    && q.response_type === 'code' && q.code_challenge_method === 'S256' && !!q.code_challenge && /^[A-Za-z0-9_-]{43,128}$/.test(q.code_challenge);

  app.get('/authorize', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    if (!validClient(q)) return reply.status(400).type('text/plain').send('invalid authorization request');
    const hidden = ['client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'response_type'].map((k) => `<input type="hidden" name="${k}" value="${esc(q[k] ?? '')}">`).join('');
    const roles = ROLES.map((r) => `<label><input type="checkbox" name="roles" value="${r}"> ${r}</label>`).join('<br>');
    return reply.type('text/html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Development sign-in</title>
<style>body{font:16px system-ui;margin:1rem;max-width:30rem}input[type=text],input[type=password]{width:100%;padding:.6rem;margin:.2rem 0 .8rem;font-size:1rem}button{padding:.7rem 1.2rem;font-size:1rem}label{display:block;padding:.2rem 0}</style></head>
<body><h1>Development sign-in</h1><p><strong>Simulator only.</strong> This stands in for a real identity provider. Any subject is accepted.</p>
<form method="post" action="/authorize">${hidden}
<label for="sub">User id</label><input id="sub" type="text" name="sub" required autocomplete="off">
<fieldset><legend>Roles</legend>${roles}</fieldset>
<label for="org">Organisation id (business roles)</label><input id="org" type="text" name="org" autocomplete="off">
<label for="mfa">Second factor (required for staff roles)</label><input id="mfa" type="password" name="mfa" autocomplete="off">
<button type="submit">Sign in</button></form></body></html>`);
  });

  app.post('/authorize', async (req, reply) => {
    const b = req.body as Record<string, string | undefined>;
    if (!validClient(b)) return reply.status(400).type('text/plain').send('invalid authorization request');
    const sub = (b.sub ?? '').trim();
    if (!sub || sub.length > 200) return reply.status(400).type('text/plain').send('a user id is required');
    const asked = [b.roles].flat().filter((r): r is string => typeof r === 'string');
    const roles = asked.filter((r) => (ROLES as readonly string[]).includes(r));
    const code = b64url(randomBytes(24));
    codes.set(code, { sub, roles, org: b.org?.trim() || null, mfa: b.mfa === mfaCode, challenge: b.code_challenge!, redirectUri: b.redirect_uri!, clientId: b.client_id!, expires: Date.now() + 60_000 });
    const url = new URL(b.redirect_uri!); url.searchParams.set('code', code); if (b.state) url.searchParams.set('state', b.state);
    return reply.redirect(url.toString(), 302);
  });

  app.post('/token', async (req, reply) => {
    const b = req.body as Record<string, string | undefined>;
    const fail = (error: string) => reply.status(400).send({ error });
    if (b.grant_type !== 'authorization_code' || !b.code || !b.code_verifier) return fail('invalid_request');
    const pending = codes.get(b.code);
    codes.delete(b.code);                                                    // single use, whatever happens next
    if (!pending || pending.expires < Date.now()) return fail('invalid_grant');
    if (pending.clientId !== b.client_id || pending.redirectUri !== b.redirect_uri) return fail('invalid_grant');
    if (b64url(createHash('sha256').update(b.code_verifier).digest()) !== pending.challenge) return fail('invalid_grant');   // PKCE
    const claims = { roles: pending.roles, ...(pending.org ? { org: pending.org } : {}), amr: pending.mfa ? ['pwd', 'mfa'] : ['pwd'] };
    const sign = (aud: string) => new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'dev-1' }).setSubject(pending.sub).setIssuer(opts.issuer).setAudience(aud).setIssuedAt().setExpirationTime(`${ttl}s`).sign(privateKey);
    return reply.header('cache-control', 'no-store').send({ access_token: await sign(opts.audience), id_token: await sign(opts.clientId), token_type: 'Bearer', expires_in: ttl });
  });

  return { app, jwks };
}
