import 'server-only';
import { createHash, randomBytes } from 'node:crypto';
import { config } from './config';

/** OpenID Connect authorization-code flow with PKCE (S256). No client secret: the browser never sees a token, the server holds it. */
export const b64url = (b: Buffer) => b.toString('base64url');

export function newLogin(): { state: string; verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(32));
  return { state: b64url(randomBytes(16)), verifier, challenge: b64url(createHash('sha256').update(verifier).digest()) };
}

export function authorizeUrl(l: { state: string; challenge: string }): string {
  const u = new URL(`${config.oidcPublic}/authorize`);
  u.search = new URLSearchParams({
    response_type: 'code', client_id: config.clientId, redirect_uri: `${config.appUrl}/auth/callback`, scope: 'openid',
    state: l.state, code_challenge: l.challenge, code_challenge_method: 'S256',
  }).toString();
  return u.toString();
}

export async function exchangeCode(code: string, verifier: string): Promise<{ accessToken: string; expiresIn: number }> {
  const r = await fetch(`${config.oidcInternal}/token`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, cache: 'no-store',
    body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: config.clientId, redirect_uri: `${config.appUrl}/auth/callback` }),
  });
  if (!r.ok) throw new Error('the sign-in could not be completed');
  const j = (await r.json()) as { access_token?: string; expires_in?: number };
  if (!j.access_token) throw new Error('the sign-in could not be completed');
  return { accessToken: j.access_token, expiresIn: j.expires_in ?? 900 };
}

/** Only same-site paths: a sign-in must never redirect to another site. */
export function safeNext(next: string | null | undefined): string {
  return next && /^\/(?![/\\])[\w\-./?=&%,:]*$/.test(next) ? next : '/';
}
