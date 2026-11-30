import type { Db } from './db.js';
import type { Notifier } from './notifier.js';

export interface Alert { key: string; severity: 'critical' | 'warning'; title: string; detail: Record<string, unknown>; runbook: string }

export interface Thresholds {
  outboxWarnSeconds: number; outboxCriticalSeconds: number;
  stuckWarnMinutes: number; stuckCriticalMinutes: number;
  unknownPayoutWarnMinutes: number; unknownPayoutCriticalMinutes: number;
  webhookBacklogMinutes: number; reconciliationStaleHours: number; integrityStaleHours: number;
  licenceWarnDays: number; licenceCriticalDays: number; approvalWarnDays: number; openExceptionWarnHours: number; nettingStuckMinutes: number;
}
export const DEFAULT_THRESHOLDS: Thresholds = {
  outboxWarnSeconds: 120, outboxCriticalSeconds: 600, stuckWarnMinutes: 10, stuckCriticalMinutes: 30, unknownPayoutWarnMinutes: 5, unknownPayoutCriticalMinutes: 30,
  webhookBacklogMinutes: 10, reconciliationStaleHours: 26, integrityStaleHours: 26, licenceWarnDays: 30, licenceCriticalDays: 7, approvalWarnDays: 14, openExceptionWarnHours: 24, nettingStuckMinutes: 60,
};

/** Exceptions that mean money or records may be wrong: any open one is critical. */
export const CRITICAL_EXCEPTIONS = ['position_break', 'statement_amount_mismatch', 'unknown_statement_line', 'missing_from_statement', 'payout_amount_mismatch', 'residual_amount_mismatch', 'residual_posting_failed', 'residual_posting_blocked', 'conflicting_event', 'netting_inconsistent', 'residual_unexplained', 'stablecoin_stuck', 'stablecoin_depeg_in_flight', 'stablecoin_failed_no_fallback', 'paid_after_attempt_ended'];

// A payment waiting on a person (a quote to approve, money to arrive, a compliance hold) is not stuck. These states are the system's to move.
const SYSTEM_DRIVEN = ['SUBMITTED', 'SCREENING', 'APPROVED', 'FUNDED', 'RESERVED', 'PAYOUT_INSTRUCTED', 'PAYOUT_FAILED', 'REFUND_PENDING'];

/**
 * What needs a person, right now. Every alert carries the runbook that says what to do. Details are ids, counts and ages only:
 * they are sent to chat and paging tools, so they never include names, amounts owed by a customer, or account data.
 */
export async function evaluateAlerts(db: Db, now: Date = new Date(), t: Thresholds = DEFAULT_THRESHOLDS): Promise<Alert[]> {
  const out: Alert[] = [];
  const add = (a: Alert) => out.push(a);
  const secs = (d: Date | string) => Math.floor((now.getTime() - new Date(d).getTime()) / 1000);

  const dead = (await db.query<{ n: number }>('SELECT count(*)::int AS n FROM outbox WHERE dead_at IS NOT NULL AND processed_at IS NULL')).rows[0]!.n;
  if (dead > 0) add({ key: 'outbox_dead_letters', severity: 'critical', title: `${dead} message(s) gave up after repeated failures`, detail: { count: dead }, runbook: 'docs/runbooks/outbox.md' });

  const oldest = (await db.query<{ at: Date | null }>('SELECT min(available_at) AS at FROM outbox WHERE processed_at IS NULL AND dead_at IS NULL AND available_at <= $1', [now])).rows[0]!.at;
  if (oldest) { const age = secs(oldest); if (age > t.outboxWarnSeconds) add({ key: 'outbox_backlog', severity: age > t.outboxCriticalSeconds ? 'critical' : 'warning', title: 'The worker is not keeping up (or is not running)', detail: { oldestPendingSeconds: age }, runbook: 'docs/runbooks/outbox.md' }); }

  const stuck = await db.query<{ id: string; state: string; mins: number }>(
    `SELECT id, state, floor(extract(epoch FROM ($2::timestamptz - updated_at)) / 60)::int AS mins FROM payment WHERE state = ANY($1) AND updated_at < $2::timestamptz - make_interval(mins => $3) ORDER BY updated_at LIMIT 50`, [SYSTEM_DRIVEN, now, t.stuckWarnMinutes]);
  if (stuck.rowCount) add({ key: 'payments_stuck', severity: stuck.rows.some((r) => r.mins >= t.stuckCriticalMinutes) ? 'critical' : 'warning', title: `${stuck.rowCount} payment(s) have not moved when the system should be moving them`, detail: { payments: stuck.rows.slice(0, 10).map((r) => ({ id: r.id, state: r.state, minutes: r.mins })) }, runbook: 'docs/runbooks/stuck-payment.md' });

  const unk = await db.query<{ id: string; mins: number }>(`SELECT id, floor(extract(epoch FROM ($1::timestamptz - updated_at)) / 60)::int AS mins FROM payment WHERE state = 'PAYOUT_UNKNOWN' AND updated_at < $1::timestamptz - make_interval(mins => $2) ORDER BY updated_at`, [now, t.unknownPayoutWarnMinutes]);
  if (unk.rowCount) add({ key: 'payout_unknown', severity: unk.rows.some((r) => r.mins >= t.unknownPayoutCriticalMinutes) ? 'critical' : 'warning', title: `${unk.rowCount} payout(s) with an unknown result: money may have moved`, detail: { payments: unk.rows.slice(0, 10).map((r) => ({ id: r.id, minutes: r.mins })) }, runbook: 'docs/runbooks/unknown-payout.md' });

  const ex = await db.query<{ kind: string; n: number; oldest: Date }>('SELECT kind, count(*)::int AS n, min(created_at) AS oldest FROM ops_exception WHERE resolved_at IS NULL GROUP BY kind');
  const critical = ex.rows.filter((r) => CRITICAL_EXCEPTIONS.includes(r.kind));
  if (critical.length) add({ key: 'exceptions_money_or_records', severity: 'critical', title: 'Open exceptions where money or records may be wrong', detail: { kinds: Object.fromEntries(critical.map((r) => [r.kind, r.n])) }, runbook: 'docs/runbooks/reconciliation-break.md' });
  const old = ex.rows.filter((r) => !CRITICAL_EXCEPTIONS.includes(r.kind) && secs(r.oldest) > t.openExceptionWarnHours * 3600);
  if (old.length) add({ key: 'exceptions_unattended', severity: 'warning', title: 'Exceptions open for more than a day', detail: { kinds: Object.fromEntries(old.map((r) => [r.kind, r.n])) }, runbook: 'docs/runbooks/exceptions.md' });

  const overdue = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM auction WHERE state='open' AND now() > deadline + interval '2 minutes'");
  if (overdue.rows[0]!.n) add({ key: 'auction_overdue', severity: 'warning', title: 'An auction is past its deadline and has not been closed (is the worker running?)', detail: { count: overdue.rows[0]!.n }, runbook: 'docs/runbooks/liquidity-auction.md' });

  // Configuration that changed through direct database access and nobody has said was expected. Nothing in the application edits these tables.
  const cfg = await db.query<{ t: string; n: number }>(
    `SELECT table_name AS t, count(*)::int AS n FROM config_change
      WHERE id > COALESCE((SELECT max(up_to_change) FROM config_change_ack), 0)
        AND (operation <> 'INSERT' OR table_name NOT IN ('membership','membership_limit'))
      GROUP BY table_name ORDER BY 1`);
  if (cfg.rowCount) add({ key: 'config_changed_directly', severity: 'warning', title: 'Configuration was changed directly in the database and has not been acknowledged', detail: { tables: Object.fromEntries(cfg.rows.map((r) => [r.t, r.n])) }, runbook: 'docs/runbooks/config-change.md' });

  const low = await db.query<{ partner_ref: string; currency: string; avail: string; minimum_level: string }>(
    `SELECT p.partner_ref, p.currency, (lb.balance - COALESCE((SELECT sum(r.amount) FROM reservation r WHERE r.pool_id = p.id AND r.state = 'active'), 0))::text AS avail, p.minimum_level::text
       FROM pool_account p JOIN ledger_balance lb ON lb.account_id = p.ledger_account_id WHERE p.minimum_level > 0 AND lb.balance - COALESCE((SELECT sum(r.amount) FROM reservation r WHERE r.pool_id = p.id AND r.state = 'active'), 0) < p.minimum_level`);
  if (low.rowCount) add({ key: 'pool_below_minimum', severity: 'warning', title: 'A pool is below its minimum: quoting in that direction stops', detail: { pools: low.rows.map((r) => ({ partner: r.partner_ref, currency: r.currency.trim() })) }, runbook: 'docs/runbooks/liquidity.md' });
  const queued = (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM ops_exception WHERE kind = 'liquidity_short' AND resolved_at IS NULL")).rows[0]!.n;
  if (queued) add({ key: 'payments_queued_for_liquidity', severity: 'warning', title: 'Paid-in payments are waiting for destination liquidity', detail: { count: queued }, runbook: 'docs/runbooks/liquidity.md' });

  const stale = await db.query<{ adapter_key: string; last: Date | null }>(
    `SELECT t.adapter_key, (SELECT max(created_at) FROM statement_import s WHERE s.adapter_key = t.adapter_key) AS last FROM (SELECT DISTINCT adapter_key FROM rail_transfer WHERE state = 'succeeded') t`);
  const lateRecon = stale.rows.filter((r) => !r.last || secs(r.last) > t.reconciliationStaleHours * 3600);
  if (lateRecon.length) add({ key: 'reconciliation_overdue', severity: 'critical', title: 'A partner has not been reconciled recently', detail: { partners: lateRecon.map((r) => r.adapter_key) }, runbook: 'docs/runbooks/reconciliation-break.md' });

  const lic = await db.query<{ adapter_key: string; days: number }>('SELECT adapter_key, ((licence_expiry) - $1::date)::int AS days FROM partner WHERE licence_expiry - $1::date <= $2 ORDER BY 2', [now, t.licenceWarnDays]);
  if (lic.rowCount) add({ key: 'partner_licence_expiring', severity: lic.rows.some((r) => r.days <= t.licenceCriticalDays) ? 'critical' : 'warning', title: 'A partner licence is expired or about to expire: policy will block that partner', detail: { partners: lic.rows.map((r) => ({ partner: r.adapter_key, daysLeft: r.days })) }, runbook: 'docs/runbooks/partner-outage.md' });
  const appr = await db.query<{ country: string; rail: string; days: number }>(`SELECT country, rail, floor(extract(epoch FROM (valid_to - $1::timestamptz)) / 86400)::int AS days FROM approval WHERE confirmed_by IS NOT NULL AND revoked_at IS NULL AND valid_to > $1 AND valid_to < $1::timestamptz + make_interval(days => $2)`, [now, t.approvalWarnDays]);
  if (appr.rowCount) add({ key: 'approval_expiring', severity: 'warning', title: 'A regulator approval expires soon: after that, the rail it covers is blocked', detail: { approvals: appr.rows.map((r) => ({ country: r.country.trim(), rail: r.rail, daysLeft: r.days })) }, runbook: 'docs/runbooks/partner-outage.md' });

  const wh = await db.query<{ n: number; oldest: Date | null }>('SELECT count(*)::int AS n, min(received_at) AS oldest FROM webhook_event WHERE processed_at IS NULL');
  if (wh.rows[0]!.n && wh.rows[0]!.oldest && secs(wh.rows[0]!.oldest) > t.webhookBacklogMinutes * 60) add({ key: 'webhooks_unprocessed', severity: 'warning', title: 'Partner webhooks received but not applied', detail: { count: wh.rows[0]!.n, oldestSeconds: secs(wh.rows[0]!.oldest) }, runbook: 'docs/runbooks/webhooks.md' });

  const net = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM netting_batch WHERE state IN ('needs_attention','residual_review') AND created_at < $1::timestamptz - make_interval(mins => $2)`, [now, t.nettingStuckMinutes]);
  if (net.rows[0]!.n) add({ key: 'netting_needs_a_person', severity: 'warning', title: 'A netting batch has been waiting for a person', detail: { count: net.rows[0]!.n }, runbook: 'docs/runbooks/netting.md' });

  const integ = (await db.query<{ ok: boolean; at: Date }>('SELECT ok, at FROM integrity_run ORDER BY at DESC LIMIT 1')).rows[0];
  if (integ && !integ.ok) add({ key: 'integrity_check_failed', severity: 'critical', title: 'The integrity check found a problem with the books or the audit log', detail: { at: integ.at.toISOString() }, runbook: 'docs/runbooks/integrity-failure.md' });
  else if (!integ || secs(integ.at) > t.integrityStaleHours * 3600) add({ key: 'integrity_check_overdue', severity: 'warning', title: 'The integrity check has not run recently', detail: { lastRun: integ?.at.toISOString() ?? null }, runbook: 'docs/runbooks/integrity-failure.md' });
  return out;
}

export interface SyncResult { opened: string[]; resolved: string[]; stillOpen: string[] }

/**
 * Makes the alert table match reality, and tells a person exactly once per change: when an alert opens, and when it clears.
 * A notification that fails to send is retried on the next pass (it stays "not yet notified"), never dropped.
 */
export async function syncAlerts(db: Db, notifier: Notifier, now: Date = new Date(), t: Thresholds = DEFAULT_THRESHOLDS): Promise<SyncResult> {
  const active = await evaluateAlerts(db, now, t);
  const keys = active.map((a) => a.key);
  const res: SyncResult = { opened: [], resolved: [], stillOpen: [] };
  for (const a of active) {
    const r = await db.query<{ id: string; fresh: boolean }>(
      `INSERT INTO alert_event (key, severity, title, detail, runbook, first_seen, last_seen) VALUES ($1,$2,$3,$4,$5,$6,$6)
       ON CONFLICT (key) WHERE resolved_at IS NULL DO UPDATE SET severity = EXCLUDED.severity, title = EXCLUDED.title, detail = EXCLUDED.detail, last_seen = EXCLUDED.last_seen
       RETURNING id, (xmax = 0) AS fresh`, [a.key, a.severity, a.title, JSON.stringify(a.detail), a.runbook, now]);
    (r.rows[0]!.fresh ? res.opened : res.stillOpen).push(a.key);
  }
  const closed = await db.query<{ key: string }>('UPDATE alert_event SET resolved_at = $2 WHERE resolved_at IS NULL AND NOT (key = ANY($1)) RETURNING key', [keys, now]);
  res.resolved.push(...closed.rows.map((r) => r.key));

  const toTell = await db.query<{ id: string; key: string; severity: 'critical' | 'warning'; title: string; detail: Record<string, unknown>; runbook: string; resolved_at: Date | null; notified_at: Date | null; resolved_notified_at: Date | null }>(
    "SELECT id, key, severity, title, detail, runbook, resolved_at, notified_at, resolved_notified_at FROM alert_event WHERE (notified_at IS NULL) OR (resolved_at IS NOT NULL AND resolved_notified_at IS NULL) ORDER BY first_seen");
  for (const a of toTell.rows) {
    try {
      if (!a.notified_at) { await notifier.send({ kind: 'alert', severity: a.severity, key: a.key, title: a.title, detail: a.detail, runbook: a.runbook, at: now.toISOString() }); await db.query('UPDATE alert_event SET notified_at = $2 WHERE id = $1', [a.id, now]); }
      if (a.resolved_at && !a.resolved_notified_at) { await notifier.send({ kind: 'resolved', severity: a.severity, key: a.key, title: a.title, detail: a.detail, runbook: a.runbook, at: now.toISOString() }); await db.query('UPDATE alert_event SET resolved_notified_at = $2 WHERE id = $1', [a.id, now]); }
    } catch { /* leave it un-notified: the next pass tries again */ }
  }
  return res;
}
