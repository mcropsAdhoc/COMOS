import { appendAudit } from './audit.js';
import type { Principal } from './auth.js';
import { requireRole } from './authz.js';
import { type Db, type Queryable, withTransaction } from './db.js';

/** Fees are configuration (plan §6), changed by two people: one enters, a different one confirms. */
export async function enterFee(db: Db, p: Principal, f: { bps: number; sourceCountry?: string; destinationCountry?: string; validFrom: Date }): Promise<string> {
  requireRole(p, 'administrator');
  return withTransaction(db, async (tx) => {
    const r = await tx.query<{ id: string }>(
      'INSERT INTO fee_schedule (source_country, destination_country, bps, valid_from, entered_by) VALUES ($1,$2,$3,$4,$5) RETURNING id',
      [f.sourceCountry ?? null, f.destinationCountry ?? null, f.bps, f.validFrom, p.userId]);
    await appendAudit(tx, { actorId: p.userId, actorRole: 'administrator', action: 'fee.entered', entityType: 'fee_schedule', entityId: r.rows[0]!.id, payload: { bps: f.bps, corridor: f.sourceCountry ? `${f.sourceCountry}>${f.destinationCountry}` : 'default' } });
    return r.rows[0]!.id;
  }, { kind: 'staff' });
}

export async function confirmFee(db: Db, p: Principal, id: string): Promise<void> {
  requireRole(p, 'administrator');
  await withTransaction(db, async (tx) => {
    const r = await tx.query('UPDATE fee_schedule SET confirmed_by = $2, confirmed_at = now() WHERE id = $1', [id, p.userId]);
    if (r.rowCount === 0) throw new Error(`fee ${id} not found`);
    await appendAudit(tx, { actorId: p.userId, actorRole: 'administrator', action: 'fee.confirmed', entityType: 'fee_schedule', entityId: id });
  }, { kind: 'staff' });
}

/** The fee in force: newest confirmed row that has started, a corridor-specific row beating the default. None = no quote. */
export async function currentFeeBps(q: Queryable, src: string, dst: string, at: Date): Promise<number | null> {
  const r = await q.query<{ bps: number }>(
    `SELECT bps FROM fee_schedule
      WHERE confirmed_by IS NOT NULL AND valid_from <= $3 AND ((source_country = $1 AND destination_country = $2) OR source_country IS NULL)
      ORDER BY (source_country IS NOT NULL) DESC, valid_from DESC LIMIT 1`, [src, dst, at]);
  return r.rows[0]?.bps ?? null;
}
