import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { migrate } from './migrate.js';

export const TEST_DB_URL = process.env.TEST_DATABASE_URL;
const dir = fileURLToPath(new URL('../../../db/migrations', import.meta.url));

/** Creates an isolated schema with all migrations applied. Call `drop()` when done. */
export async function createTestDb(): Promise<{ pool: pg.Pool; drop: () => Promise<void> }> {
  const schema = `t_${process.pid}_${Date.now()}_${randomBytes(4).toString('hex')}`;
  const admin = new pg.Pool({ connectionString: TEST_DB_URL });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: TEST_DB_URL, options: `-c search_path=${schema}`, max: 12 });
  await migrate(pool, dir);
  return {
    pool,
    drop: async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); },
  };
}
