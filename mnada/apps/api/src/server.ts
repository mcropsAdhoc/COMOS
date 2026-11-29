import { createRemoteJWKSet } from 'jose';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { LocalKeyProvider } from './crypto.js';
import { createPool } from './db.js';

const config = loadConfig();
const db = createPool(config.DATABASE_URL);
// A real deployment must supply a managed key service here; the local key is for simulator mode only (R8).
if (!config.FIELD_ENCRYPTION_KEY) throw new Error('FIELD_ENCRYPTION_KEY is required');
const app = buildApp({ config, db, keys: createRemoteJWKSet(new URL(config.OIDC_JWKS_URI)), fieldKeys: new LocalKeyProvider(config.FIELD_ENCRYPTION_KEY) });

const close = async () => {
  await app.close();
  await db.end();
};
process.on('SIGTERM', () => void close());
process.on('SIGINT', () => void close());

await app.listen({ port: config.PORT, host: '0.0.0.0' });
