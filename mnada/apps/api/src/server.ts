import { createRemoteJWKSet } from 'jose';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { FxRateSimulator, ScreeningSimulator, SimulatedRegistry } from '@mnada/simulators';
import { LocalKeyProvider } from './crypto.js';
import { createPool } from './db.js';

const config = loadConfig();
const db = createPool(config.DATABASE_URL);
// A real deployment must supply a managed key service here; the local key is for simulator mode only (R8).
if (!config.FIELD_ENCRYPTION_KEY) throw new Error('FIELD_ENCRYPTION_KEY is required');
const fieldKeys = new LocalKeyProvider(config.FIELD_ENCRYPTION_KEY);
// Webhooks only need signature verification and the database. Outbound partner calls happen in the worker.
// Real partner adapters arrive only with partner specifications and sandbox access (R8).
const settlement = { db, adapters: new SimulatedRegistry(), fx: new FxRateSimulator(), screening: new ScreeningSimulator(), fieldKeys };
const app = buildApp({ config, db, keys: createRemoteJWKSet(new URL(config.OIDC_JWKS_URI)), fieldKeys, settlement });

const close = async () => {
  await app.close();
  await db.end();
};
process.on('SIGTERM', () => void close());
process.on('SIGINT', () => void close());

await app.listen({ port: config.PORT, host: '0.0.0.0' });
