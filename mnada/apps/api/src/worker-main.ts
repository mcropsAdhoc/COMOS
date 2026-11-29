import { ScreeningSimulator, SimulatedRegistry, FxRateSimulator } from '@mnada/simulators';
import { loadConfig } from './config.js';
import { LocalKeyProvider } from './crypto.js';
import { createPool } from './db.js';
import { processBatch, type Handler } from './outbox.js';
import { advance, sweep, type SettlementDeps } from './settlement.js';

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

let stop = false;
process.on('SIGTERM', () => { stop = true; });
process.on('SIGINT', () => { stop = true; });
let lastSweep = 0;
while (!stop) {
  const { done, failed } = await processBatch(db, handlers);
  if (Date.now() - lastSweep > 5000) { await sweep(deps); lastSweep = Date.now(); } // timers, polls, queued liquidity, expiries
  if (done + failed === 0) await new Promise((r) => setTimeout(r, 1000));
}
await db.end();
