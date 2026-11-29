import { AuthError, type Principal, type Role } from './auth.js';
import type { Scope } from './db.js';

export const BUSINESS_ROLES: readonly Role[] = ['business_maker', 'business_approver'];

export function requireRole(principal: Principal, ...allowed: Role[]): Role {
  const role = principal.roles.find((r) => allowed.includes(r));
  if (!role) throw new AuthError(403, `requires one of: ${allowed.join(', ')}`);
  return role;
}

/** Business users are confined to their organisation; staff roles see across tenants. */
export function scopeFor(principal: Principal): Scope {
  if (principal.roles.some((r) => !BUSINESS_ROLES.includes(r))) return { kind: 'staff' };
  if (!principal.organisationId) throw new AuthError(403, 'no organisation on token');
  return { kind: 'tenant', organisationId: principal.organisationId };
}

export function requireOrgAccess(principal: Principal, organisationId: string): void {
  const scope = scopeFor(principal);
  if (scope.kind === 'tenant' && scope.organisationId !== organisationId) throw new AuthError(403, 'organisation mismatch');
}
