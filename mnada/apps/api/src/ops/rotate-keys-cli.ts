import { KeyRing } from '../crypto.js';
import { loadConfig } from '../config.js';
import { createPool } from '../db.js';
import { fieldKeyUsage, rotateFieldKeys } from '../key-rotation.js';

// usage: rotate-keys [--dry-run]     (needs the same FIELD_ENCRYPTION_* settings as the API, with the OLD key listed in FIELD_ENCRYPTION_OLD_KEYS)
const config = loadConfig(); if (!config.FIELD_ENCRYPTION_KEY) throw new Error('FIELD_ENCRYPTION_KEY is required');
const keys = KeyRing.fromConfig({ ...config, FIELD_ENCRYPTION_KEY: config.FIELD_ENCRYPTION_KEY });
const db = createPool(config.DATABASE_URL);
try {
  console.log('before:', JSON.stringify(await fieldKeyUsage(db)));
  const r = await rotateFieldKeys(db, keys, { dryRun: process.argv.includes('--dry-run') });
  console.log(`${process.argv.includes('--dry-run') ? 'would rotate' : 'rotated'}: ${r.rotated}; already on the current key: ${r.alreadyCurrent}; unreadable: ${r.unreadable.length}`);
  for (const u of r.unreadable) console.log(`  UNREADABLE ${u.table} ${u.id}: ${u.reason}`);
  console.log('after: ', JSON.stringify(await fieldKeyUsage(db)));
  process.exitCode = r.unreadable.length ? 1 : 0;
} finally { await db.end(); }
