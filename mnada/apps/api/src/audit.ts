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

type Row = { seq: string; actor_id: string | null; actor_role: string | null; action: string; entity_type: string; entity_id: string; payload: unknown; prev_hash: string | null; hash: string };
const bodyOf = (r: Row) => ({ actorId: r.actor_id, actorRole: r.actor_role, action: r.action, entityType: r.entity_type, entityId: r.entity_id, payload: r.payload });

/** Walks the chain in pages after `from` (exclusive), so memory stays flat however long the log is. Returns the first broken seq, or the last good one. */
async function walk(db: Queryable, from: { seq: string; hash: string | null }, batch: number): Promise<{ broken: string | null; last: { seq: string; hash: string | null }; checked: number }> {
  let cursor = from; let checked = 0;
  for (;;) {
    const page = await db.query<Row>('SELECT * FROM audit_event WHERE seq > $1 ORDER BY seq LIMIT $2', [cursor.seq, batch]);
    if (page.rows.length === 0) return { broken: null, last: cursor, checked };
    let prev = cursor.hash;
    for (const r of page.rows) {
      if (r.prev_hash !== prev || computeHash(prev, bodyOf(r)) !== r.hash) return { broken: r.seq, last: cursor, checked };
      prev = r.hash; checked++;
    }
    const lastRow = page.rows[page.rows.length - 1]!; cursor = { seq: lastRow.seq, hash: lastRow.hash };
  }
}

/** Re-computes the whole chain from the start; returns the seq of the first broken row, or null if intact. */
export async function verifyAuditChain(db: Queryable, batch = 5000): Promise<string | null> {
  return (await walk(db, { seq: '0', hash: null }, batch)).broken;
}

export interface AuditVerification { broken: string | null; checked: number; mode: 'full' | 'incremental'; checkpointSeq: string | null }
/**
 * Routine verification: re-checks only what was added since the last checkpoint, plus the checkpoint row itself, then records a new checkpoint.
 * It cannot see damage to rows BEFORE the checkpoint: that is what the periodic full pass is for. With no checkpoint it does a full pass.
 * A checkpoint is written only after a clean pass, and the first break is never checkpointed over.
 */
export async function verifyAuditIncremental(db: Queryable, opts: { full?: boolean; batch?: number } = {}): Promise<AuditVerification> {
  const batch = opts.batch ?? 5000;
  const cp = (await db.query<{ seq: string; hash: string }>('SELECT seq, hash FROM audit_checkpoint ORDER BY seq DESC LIMIT 1')).rows[0];
  let from: { seq: string; hash: string | null } = { seq: '0', hash: null }; let mode: 'full' | 'incremental' = 'full';
  if (cp && !opts.full) {
    const row = (await db.query<Row>('SELECT * FROM audit_event WHERE seq = $1', [cp.seq])).rows[0];
    if (!row || row.hash !== cp.hash || computeHash(row.prev_hash, bodyOf(row)) !== row.hash) return { broken: cp.seq, checked: 0, mode: 'incremental', checkpointSeq: cp.seq };   // the event a checkpoint vouched for has changed or gone
    from = { seq: cp.seq, hash: cp.hash }; mode = 'incremental';
  }
  const r = await walk(db, from, batch);
  if (r.broken === null && r.last.hash !== null && r.last.seq !== cp?.seq) {
    await db.query('INSERT INTO audit_checkpoint (seq, hash, full_check) VALUES ($1,$2,$3) ON CONFLICT (seq) DO NOTHING', [r.last.seq, r.last.hash, mode === 'full']);
  }
  return { broken: r.broken, checked: r.checked, mode, checkpointSeq: r.broken === null ? r.last.seq : (cp?.seq ?? null) };
}
