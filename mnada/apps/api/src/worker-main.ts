import { buildBackends } from './runtime.js';
import { loadConfig } from './config.js';
import { createPool } from './db.js';
import { processBatch, type Handler } from './outbox.js';
import { runNetting } from './netting.js';
import { syncAlerts } from './alerts.js';
import { recordIntegrity, runIntegrity } from './integrity.js';
import { LogNotifier, WebhookNotifier } from './notifier.js';
import { advance, sweep, type SettlementDeps } from './settlement.js';
import { DEFAULT_MONITORING } from '@mnada/insights';
import { monitorPayments } from './insights.js';
import { reconcileStatements } from './statements.js';

const config = loadConfig();
// R8: only simulators and mocks exist. A real partner needs a specification, a sandbox and an agreement, and wiring it in is a reviewed change.
const backends = await buildBackends(config);
for (const line of backends.describe) console.log(line);
const db = createPool(config.DATABASE_URL);
const deps: SettlementDeps = {
  db, adapters: backends.adapters, fx: backends.fx, screening: backends.screening, fieldKeys: backends.fieldKeys,
  stablecoinMaxDepegBps: config.STABLECOIN_MAX_DEPEG_BPS, stablecoinConfirmSeconds: config.STABLECOIN_CONFIRM_SECONDS,
  auctionSeconds: config.AUCTION_SECONDS, auctionReserveBps: config.AUCTION_RESERVE_BPS,
};

// Every state change enqueues a message; handling it drives the payment's next system step. At-least-once delivery is
// safe because advance() is idempotent and re-checks state under a lock.
const handlers: Record<string, Handler> = {
  'payment.state_changed': async (m) => { await advance(deps, String(m.payload.paymentId)); },
};

const every = (name: string, fallback: number) => Number(process.env[name] ?? fallback) * 1000;
const NETTING_EVERY = every('NETTING_EVERY_SECONDS', 3600);       // the netting window: configurable
const RECONCILE_EVERY = every('RECONCILE_EVERY_SECONDS', 86_400); // daily, per plan §4

const notifier = config.ALERT_WEBHOOK_URL ? new WebhookNotifier(config.ALERT_WEBHOOK_URL, config.ALERT_WEBHOOK_SECRET) : new LogNotifier();
const ALERTS_EVERY = every('ALERTS_EVERY_SECONDS', 30);
const INTEGRITY_EVERY = every('INTEGRITY_EVERY_SECONDS', 3600);
/** Routine checks read only new audit events; the whole chain is re-verified this often, because a change to an old row is invisible to the routine check. */
const FULL_AUDIT_EVERY = every('FULL_AUDIT_EVERY_SECONDS', 86_400);
let lastFullAudit = 0;
const MONITOR_EVERY = every('MONITOR_EVERY_SECONDS', 60);
let lastMonitor = 0;

let stop = false;
process.on('SIGTERM', () => { stop = true; });
process.on('SIGINT', () => { stop = true; });
let lastAlerts = 0; let lastIntegrity = 0; let lastSweep = 0; let lastNetting = Date.now(); let lastReconcile = Date.now();
while (!stop) {
  const { done, failed } = await processBatch(db, handlers, { concurrency: Number(process.env.WORKER_CONCURRENCY ?? 8) });
  if (Date.now() - lastSweep > 5000) { await sweep(deps); lastSweep = Date.now(); } // timers, polls, queued liquidity, expiries
  if (Date.now() - lastNetting > NETTING_EVERY) { await runNetting(deps, { actor: { id: 'worker' } }).catch((e) => console.error('netting failed', e instanceof Error ? e.message : e)); lastNetting = Date.now(); }
  if (Date.now() - lastReconcile > RECONCILE_EVERY) {
    const partners = await db.query<{ adapter_key: string }>('SELECT DISTINCT adapter_key FROM partner');
    for (const p of partners.rows) await reconcileStatements(deps, p.adapter_key, new Date(Date.now() - 2 * 86_400_000), new Date(), 'worker').catch((e) => console.error('reconciliation failed', e instanceof Error ? e.message : e));
    lastReconcile = Date.now();
  }
  // Watching itself: what needs a person is evaluated, de-duplicated and sent here, so a stuck payment is noticed even when nobody is looking at a screen.
  if (Date.now() - lastIntegrity > INTEGRITY_EVERY) { await runIntegrity(db, { audit: Date.now() - lastFullAudit > FULL_AUDIT_EVERY ? 'full' : 'incremental' }).then((r) => { if (r.checks.find((c) => c.name === 'audit_chain')?.note.startsWith('whole chain')) lastFullAudit = Date.now(); return r; }).then((r) => recordIntegrity(db, r)).catch((e) => console.error('integrity check could not run', e instanceof Error ? e.message : e)); lastIntegrity = Date.now(); }
  // Advisory scoring of new payments: it raises review items for people and never touches a payment.
  if (Date.now() - lastMonitor > MONITOR_EVERY) { await monitorPayments(db, { cfg: { ...DEFAULT_MONITORING, reviewAt: config.MONITOR_REVIEW_AT }, sampleBps: config.MONITOR_SAMPLE_BPS }).catch((e) => console.error('monitoring failed', e instanceof Error ? e.message : e)); lastMonitor = Date.now(); }
  if (Date.now() - lastAlerts > ALERTS_EVERY) { await syncAlerts(db, notifier).catch((e) => console.error('alert evaluation failed', e instanceof Error ? e.message : e)); lastAlerts = Date.now(); }
  if (done + failed === 0) await new Promise((r) => setTimeout(r, 1000));
}
await db.end();
