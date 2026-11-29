import type { FastifyRequest } from 'fastify';
import { type CryptoKey, type JWK, type JWTVerifyGetKey, jwtVerify, type KeyObject } from 'jose';

export const ROLES = [
  'business_maker',
  'business_approver',
  'partner_operator',
  'mnada_operations',
  'compliance_officer',
  'administrator',
] as const;
export type Role = (typeof ROLES)[number];

/** Every role except the business ones is privileged; privileged roles require multi-factor (plan §2). */
const MFA_REQUIRED: ReadonlySet<Role> = new Set<Role>([
  'business_approver',
  'partner_operator',
  'mnada_operations',
  'compliance_officer',
  'administrator',
]);

export interface Principal {
  userId: string;
  organisationId: string | null;
  roles: Role[];
  mfa: boolean;
}

export class AuthError extends Error {
  constructor(public readonly status: 401 | 403, message: string) {
    super(message);
    this.name = 'AuthError';
  }
}

export type KeyResolver = JWTVerifyGetKey | CryptoKey | KeyObject | JWK | Uint8Array;

export interface VerifyOptions {
  issuer: string;
  audience: string;
}

export async function verifyBearer(token: string, key: KeyResolver, opts: VerifyOptions): Promise<Principal> {
  let payload: Record<string, unknown>;
  try {
    ({ payload } = await jwtVerify(token, key as CryptoKey, { issuer: opts.issuer, audience: opts.audience, algorithms: ['RS256', 'ES256', 'EdDSA'] }));
  } catch {
    throw new AuthError(401, 'invalid token');
  }
  const sub = payload.sub;
  if (typeof sub !== 'string' || sub === '') throw new AuthError(401, 'token has no subject');
  const rawRoles = Array.isArray(payload.roles) ? payload.roles : [];
  const roles = rawRoles.filter((r): r is Role => (ROLES as readonly unknown[]).includes(r));
  const amr = Array.isArray(payload.amr) ? payload.amr : [];
  const mfa = amr.includes('mfa');
  const org = typeof payload.org === 'string' ? payload.org : null;
  // Unknown role strings are dropped; privileged roles without MFA are dropped too, so a stolen
  // password alone never yields privileged access.
  const effective = roles.filter((r) => !MFA_REQUIRED.has(r) || mfa);
  return { userId: sub, organisationId: org, roles: effective, mfa };
}

declare module 'fastify' {
  interface FastifyRequest {
    principal: Principal | null;
  }
}

export function authenticate(key: KeyResolver, opts: VerifyOptions) {
  return async (req: FastifyRequest): Promise<void> => {
    req.principal = null;
    const header = req.headers.authorization;
    if (!header) return;
    const [scheme, token] = header.split(' ');
    if (scheme?.toLowerCase() !== 'bearer' || !token) throw new AuthError(401, 'malformed authorization header');
    req.principal = await verifyBearer(token, key, opts);
  };
}

/** Default-deny guard: no principal, or none of the allowed roles, means refused. */
export function requireRole(...allowed: Role[]) {
  return async (req: FastifyRequest): Promise<void> => {
    if (!req.principal) throw new AuthError(401, 'authentication required');
    if (!req.principal.roles.some((r) => allowed.includes(r))) throw new AuthError(403, 'insufficient role');
  };
}
