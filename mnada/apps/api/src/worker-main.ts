import { ScreeningSimulator, SimulatedRegistry, FxRateSimulator } from '@mnada/simulators';
import { loadConfig } from './config.js';
import { LocalKeyProvider } from './crypto.js';
import { createPool } from './db.js';
import { processBatch, type Handler } from './outbox.js';
import { runNetting } from './netting.js';
import { advance, sweep, type SettlementDeps } from './settlement.js';
import { reconcileStatements } from './statements.js';

const config = loadConfig();
if (config.MNADA_MODE !== 'simulator') throw new Error('only simulator adapters exist so far (R8): real adapters need partner specs and sandbox access');
if (!config.FIELD_ENCRYPTION_KEY) throw new Error('FIELD_ENCRYPTION_KEY is required');
const db = createPool(config.DATABASE_URL);
const deps: SettlementDeps = {
  db, adapters: new SimulatedRegistry(), fx: new FxRateSimulator(), screening: new ScreeningSimulator(),
  fieldKeys: new LocalKeyProvider(config.FIELD_ENCRYPTION_KEY),
};

// Every state change enqueues a message; handling it drives the payment's next system step. At-least-once delivery is
// safe because advance() is idempotent and re-checks state under a lock.
const handlers: Record<string, Handler> = {
  'payment.state_changed': async (m) => { await advance(deps, String(m.payload.paymentId)); },
};

const every = (name: string, fallback: number) => Number(process.env[name] ?? fallback) * 1000;
const NETTING_EVERY = every('NETTING_EVERY_SECONDS', 3600);       // the netting window: configurable
const RECONCILE_EVERY = every('RECONCILE_EVERY_SECONDS', 86_400); // daily, per plan §4

let stop = false;
process.on('SIGTERM', () => { stop = true; });
process.on('SIGINT', () => { stop = true; });
let lastSweep = 0; let lastNetting = Date.now(); let lastReconcile = Date.now();
while (!stop) {
  const { done, failed } = await processBatch(db, handlers);
  if (Date.now() - lastSweep > 5000) { await sweep(deps); lastSweep = Date.now(); } // timers, polls, queued liquidity, expiries
  if (Date.now() - lastNetting > NETTING_EVERY) { await runNetting(deps, { actor: { id: 'worker' } }).catch((e) => console.error('netting failed', e instanceof Error ? e.message : e)); lastNetting = Date.now(); }
  if (Date.now() - lastReconcile > RECONCILE_EVERY) {
    const partners = await db.query<{ adapter_key: string }>('SELECT DISTINCT adapter_key FROM partner');
    for (const p of partners.rows) await reconcileStatements(deps, p.adapter_key, new Date(Date.now() - 2 * 86_400_000), new Date(), 'worker').catch((e) => console.error('reconciliation failed', e instanceof Error ? e.message : e));
    lastReconcile = Date.now();
  }
  if (done + failed === 0) await new Promise((r) => setTimeout(r, 1000));
}
await db.end();
