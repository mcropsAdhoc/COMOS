import { fileURLToPath } from 'node:url';
import { createPool } from './db.js';
import { migrate } from './migrate.js';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
const dir = process.env.MIGRATIONS_DIR ?? fileURLToPath(new URL('../../../db/migrations', import.meta.url));
const db = createPool(url);
try {
  const r = await migrate(db, dir);
  console.log(`migrations applied: ${r.applied.length}, already applied: ${r.skipped.length}`);
} finally {
  await db.end();
}
