import { createHash } from 'node:crypto';
import { redact } from '@mnada/shared';
import type { Queryable } from './db.js';

export interface AuditInput {
  actorId: string | null;
  actorRole: string | null;
  action: string; // e.g. "payment.transition"
  entityType: string;
  entityId: string;
  payload?: Record<string, unknown>;
}

export interface AuditEvent {
  seq: string;
  hash: string;
  prevHash: string | null;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function computeHash(prevHash: string | null, body: unknown): string {
  return createHash('sha256').update(`${prevHash ?? ''}|${canonical(body)}`).digest('hex');
}

/**
 * Appends one audit event. Must be called inside the same transaction as the state change it records.
 * Events form a hash chain; a transaction-scoped advisory lock serialises appends so the chain has no forks.
 * Payloads are redacted before storage (no personal data in audit rows).
 */
export async function appendAudit(tx: Queryable, input: AuditInput): Promise<AuditEvent> {
  await tx.query('SELECT pg_advisory_xact_lock(727002)');
  const prev = await tx.query<{ hash: string }>('SELECT hash FROM audit_event ORDER BY seq DESC LIMIT 1');
  const prevHash = prev.rows[0]?.hash ?? null;
  const payload = redact(input.payload ?? {});
  const body = {
    actorId: input.actorId,
    actorRole: input.actorRole,
    action: input.action,
    entityType: input.entityType,
    entityId: input.entityId,
    payload,
  };
  const hash = computeHash(prevHash, body);
  const res = await tx.query<{ seq: string }>(
    `INSERT INTO audit_event (actor_id, actor_role, action, entity_type, entity_id, payload, prev_hash, hash)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING seq`,
    [input.actorId, input.actorRole, input.action, input.entityType, input.entityId, JSON.stringify(payload), prevHash, hash],
  );
  return { seq: res.rows[0]!.seq, hash, prevHash };
}

/** Re-computes the chain; returns the seq of the first broken row, or null if intact. */
export async function verifyAuditChain(db: Queryable): Promise<string | null> {
  const rows = await db.query<{
    seq: string; actor_id: string | null; actor_role: string | null; action: string;
    entity_type: string; entity_id: string; payload: unknown; prev_hash: string | null; hash: string;
  }>('SELECT * FROM audit_event ORDER BY seq');
  let prev: string | null = null;
  for (const r of rows.rows) {
    const body = {
      actorId: r.actor_id, actorRole: r.actor_role, action: r.action,
      entityType: r.entity_type, entityId: r.entity_id, payload: r.payload,
    };
    if (r.prev_hash !== prev || computeHash(prev, body) !== r.hash) return r.seq;
    prev = r.hash;
  }
  return null;
}
