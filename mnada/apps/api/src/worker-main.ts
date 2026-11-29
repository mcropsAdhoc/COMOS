import { loadConfig } from './config.js';
import { createPool } from './db.js';
import { processBatch, type Handler } from './outbox.js';

// Real handlers (adapters) arrive with M3. Until then the worker only logs state changes, without payloads.
const handlers: Record<string, Handler> = {
  'payment.state_changed': async (m) => console.log(`payment.state_changed id=${m.id} dedupe=${m.dedupeKey}`),
};

const config = loadConfig();
const db = createPool(config.DATABASE_URL);
let stop = false;
process.on('SIGTERM', () => { stop = true; });
process.on('SIGINT', () => { stop = true; });
while (!stop) {
  const { done, failed } = await processBatch(db, handlers);
  if (done + failed === 0) await new Promise((r) => setTimeout(r, 1000));
}
await db.end();
