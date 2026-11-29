import 'server-only';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { config } from './config';

export const SESSION_COOKIE = 'mnada_session';
export const OIDC_COOKIE = 'mnada_oidc';

export type Role = 'business_maker' | 'business_approver' | 'partner_operator' | 'mnada_operations' | 'compliance_officer' | 'administrator';
export interface Session { token: string; userId: string; roles: Role[]; organisationId: string | null; expiresAt: number }

export const BUSINESS: Role[] = ['business_maker', 'business_approver'];
const BUSINESS_NO_MFA: Role[] = ['business_maker'];
export const STAFF: Role[] = ['partner_operator', 'mnada_operations', 'compliance_officer', 'administrator'];

/** The token's claims, for showing the right screens. The API verifies the token on every call; this is never the access decision. */
function decode(token: string): Session | null {
  try {
    const part = token.split('.')[1];
    if (!part) return null;
    const c = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as { sub?: string; roles?: Role[]; org?: string; exp?: number; amr?: string[] };
    if (!c.sub || typeof c.exp !== 'number' || c.exp * 1000 < Date.now()) return null;
    // Mirrors the API's rule so the screens match what it will allow: every role except the maker's needs a second factor.
    const mfa = Array.isArray(c.amr) && c.amr.includes('mfa');
    const roles = (Array.isArray(c.roles) ? c.roles : []).filter((r) => (BUSINESS_NO_MFA as string[]).includes(r) || mfa);
    return { token, userId: c.sub, roles, organisationId: c.org ?? null, expiresAt: c.exp * 1000 };
  } catch { return null; }
}

export async function getSession(): Promise<Session | null> {
  const t = (await cookies()).get(SESSION_COOKIE)?.value;
  return t ? decode(t) : null;
}

export async function setSession(token: string, maxAgeSeconds: number): Promise<void> {
  (await cookies()).set(SESSION_COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: config.secureCookies, path: '/', maxAge: maxAgeSeconds });
}
export async function clearSession(): Promise<void> { (await cookies()).delete(SESSION_COOKIE); }

/** Sends a signed-out visitor to sign in, then back where they were. */
export function loginUrl(next: string): string { return `/auth/login?next=${encodeURIComponent(next)}`; }

export async function requireSession(next: string): Promise<Session> {
  const s = await getSession();
  if (!s) redirect(loginUrl(next));
  return s;
}

export const hasAny = (s: Session, ...roles: Role[]) => s.roles.some((r) => roles.includes(r));
export const isBusiness = (s: Session) => hasAny(s, ...BUSINESS);
export const isStaff = (s: Session) => hasAny(s, ...STAFF);
