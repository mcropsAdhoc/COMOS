import { createRemoteJWKSet } from 'jose';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { buildBackends } from './runtime.js';
import { LogNotifier, WebhookNotifier } from './notifier.js';
import { closePools, createPool, createScopedPools } from './db.js';

const config = loadConfig();
const db = config.DATABASE_URL_TENANT && config.DATABASE_URL_STAFF
  ? createScopedPools({ system: config.DATABASE_URL, tenant: config.DATABASE_URL_TENANT, staff: config.DATABASE_URL_STAFF })
  : createPool(config.DATABASE_URL);
// Which backends are in use (local key or the MOCK key service; in-process simulators or the wire protocol to mock partners) is decided in one place.
const { fieldKeys, adapters, fx, screening, describe } = await buildBackends(config);
// Webhooks only need signature verification and the database. Outbound partner calls happen in the worker.
// Real partner adapters arrive only with partner specifications and sandbox access (R8).
const settlement = { db, adapters, fx, screening, fieldKeys };
const notifier = config.ALERT_WEBHOOK_URL ? new WebhookNotifier(config.ALERT_WEBHOOK_URL, config.ALERT_WEBHOOK_SECRET) : new LogNotifier();
const app = buildApp({ rateLimit: { store: config.RATE_LIMIT_STORE }, config, db, keys: createRemoteJWKSet(new URL(config.OIDC_JWKS_URI)), fieldKeys, settlement, notifier, trustProxy: config.TRUST_PROXY === 'true', hsts: config.MNADA_MODE !== 'simulator', ...(config.METRICS_TOKEN ? { metricsToken: config.METRICS_TOKEN } : {}) });

const close = async () => {
  await app.close();
  await closePools(db);
};
process.on('SIGTERM', () => void close());
process.on('SIGINT', () => void close());

await app.listen({ port: config.PORT, host: '0.0.0.0' });
for (const line of describe) app.log.info(line);
