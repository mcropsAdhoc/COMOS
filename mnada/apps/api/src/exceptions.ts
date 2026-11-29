import { appendAudit } from './audit.js';
import type { Principal } from './auth.js';
import { requireRole } from './authz.js';
import { type Db, withTransaction } from './db.js';

export interface ExceptionView {
  id: string; kind: string; paymentId: string | null; details: Record<string, unknown>;
  createdAt: Date; resolvedAt: Date | null; resolvedBy: string | null; resolution: string | null;
}
type Row = { created_at_text?: string; id: string; kind: string; payment_id: string | null; details: Record<string, unknown>; created_at: Date; resolved_at: Date | null; resolved_by: string | null; resolution: string | null };
const view = (r: Row): ExceptionView => ({ id: r.id, kind: r.kind, paymentId: r.payment_id, details: r.details, createdAt: r.created_at, resolvedAt: r.resolved_at, resolvedBy: r.resolved_by, resolution: r.resolution });

/** Cursor-paginated (keyset on created_at, id). The cursor is opaque to callers. */
export async function listExceptions(db: Db, p: Principal, opts: { status?: 'open' | 'resolved' | 'all'; kind?: string; limit?: number; cursor?: string } = {}): Promise<{ items: ExceptionView[]; nextCursor: string | null }> {
  requireRole(p, 'mnada_operations', 'compliance_officer', 'partner_operator');
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  let after: { t: string; id: string } | null = null;
  if (opts.cursor) {
    try { after = JSON.parse(Buffer.from(opts.cursor, 'base64url').toString('utf8')) as { t: string; id: string }; }
    catch { throw Object.assign(new Error('invalid cursor'), { statusCode: 400 }); }
  }
  const status = opts.status ?? 'open';
  return withTransaction(db, async (tx) => {
    const r = await tx.query<Row>(
      `SELECT id, kind, payment_id, details, created_at, created_at::text AS created_at_text, resolved_at, resolved_by, resolution FROM ops_exception
        WHERE ($1 = 'all' OR ($1 = 'open' AND resolved_at IS NULL) OR ($1 = 'resolved' AND resolved_at IS NOT NULL))
          AND ($2::text IS NULL OR kind = $2)
          AND ($3::timestamptz IS NULL OR (created_at, id) > ($3, $4::uuid))
        ORDER BY created_at, id LIMIT $5`, [status, opts.kind ?? null, after?.t ?? null, after?.id ?? null, limit + 1]);
    const items = r.rows.slice(0, limit).map(view);
    // The cursor carries the database's own timestamp text: a JS Date would cut microseconds and repeat rows.
    const last = r.rows.length > limit ? r.rows[limit - 1] : null;
    return { items, nextCursor: last ? Buffer.from(JSON.stringify({ t: last.created_at_text, id: last.id })).toString('base64url') : null };
  }, { kind: 'staff' });
}

/** Closing an exception is a decision by a person, with a reason, on the record. It does not change any payment or ledger state. */
export async function resolveException(db: Db, p: Principal, id: string, resolution: string): Promise<ExceptionView> {
  requireRole(p, 'mnada_operations', 'compliance_officer');
  if (resolution.trim().length < 5) throw Object.assign(new Error('a written resolution is required'), { statusCode: 400 });
  return withTransaction(db, async (tx) => {
    const r = await tx.query<Row>(
      `UPDATE ops_exception SET resolved_at = now(), resolved_by = $2, resolution = $3 WHERE id = $1 AND resolved_at IS NULL
       RETURNING id, kind, payment_id, details, created_at, resolved_at, resolved_by, resolution`, [id, p.userId, resolution]);
    if (!r.rows[0]) throw Object.assign(new Error('exception not found or already resolved'), { statusCode: 404 });
    await appendAudit(tx, { actorId: p.userId, actorRole: p.roles[0] ?? null, action: 'exception.resolved', entityType: 'ops_exception', entityId: id, payload: { kind: r.rows[0].kind, resolution } });
    return view(r.rows[0]);
  }, { kind: 'staff' });
}
