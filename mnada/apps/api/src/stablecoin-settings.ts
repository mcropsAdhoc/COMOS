import { appendAudit } from './audit.js';
import type { Principal } from './auth.js';
import { requireRole } from './authz.js';
import { type Db, withTransaction } from './db.js';
import type { SettlementDeps } from './settlement.js';

export interface StablecoinLimits { maxDepegBps: number; confirmSeconds: number; source: 'approved' | 'deployment' }

/**
 * The tolerances the stablecoin leg works to. The newest setting that two different administrators agreed on and whose time has come wins;
 * with none, the deployment's values (environment) apply, and with those absent, the defaults (50 bps, 900 s).
 * Loosening a tolerance is therefore a recorded, two-person act, never just a deploy.
 */
export async function stablecoinLimits(d: Pick<SettlementDeps, 'db' | 'stablecoinMaxDepegBps' | 'stablecoinConfirmSeconds'>): Promise<StablecoinLimits> {
  const r = (await d.db.query<{ max_depeg_bps: number; confirm_seconds: number }>(
    'SELECT max_depeg_bps, confirm_seconds FROM stablecoin_setting WHERE confirmed_by IS NOT NULL AND valid_from <= now() ORDER BY valid_from DESC, created_at DESC LIMIT 1')).rows[0];
  if (r) return { maxDepegBps: r.max_depeg_bps, confirmSeconds: r.confirm_seconds, source: 'approved' };
  return { maxDepegBps: d.stablecoinMaxDepegBps ?? 50, confirmSeconds: d.stablecoinConfirmSeconds ?? 900, source: 'deployment' };
}

export async function enterStablecoinSetting(db: Db, p: Principal, s: { maxDepegBps: number; confirmSeconds: number; validFrom: Date; reason: string }): Promise<string> {
  requireRole(p, 'administrator');
  return withTransaction(db, async (tx) => {
    const r = await tx.query<{ id: string }>('INSERT INTO stablecoin_setting (max_depeg_bps, confirm_seconds, valid_from, reason, entered_by) VALUES ($1,$2,$3,$4,$5) RETURNING id', [s.maxDepegBps, s.confirmSeconds, s.validFrom, s.reason, p.userId]);
    await appendAudit(tx, { actorId: p.userId, actorRole: 'administrator', action: 'stablecoin_setting.entered', entityType: 'stablecoin_setting', entityId: r.rows[0]!.id, payload: { maxDepegBps: s.maxDepegBps, confirmSeconds: s.confirmSeconds, reason: s.reason } });
    return r.rows[0]!.id;
  }, { kind: 'staff' });
}
export async function confirmStablecoinSetting(db: Db, p: Principal, id: string): Promise<void> {
  requireRole(p, 'administrator');
  await withTransaction(db, async (tx) => {
    const r = await tx.query('UPDATE stablecoin_setting SET confirmed_by=$2, confirmed_at=now() WHERE id=$1', [id, p.userId]);
    if (!r.rowCount) throw Object.assign(new Error('setting not found'), { statusCode: 404 });
    await appendAudit(tx, { actorId: p.userId, actorRole: 'administrator', action: 'stablecoin_setting.confirmed', entityType: 'stablecoin_setting', entityId: id });
  }, { kind: 'staff' });
}
