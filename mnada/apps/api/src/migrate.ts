import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Db } from './db.js';
import { withTransaction } from './db.js';

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

/** Applies db/migrations/*.sql in filename order, once each, each in its own transaction. */
export async function migrate(db: Db, dir: string): Promise<MigrationResult> {
  await db.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const result: MigrationResult = { applied: [], skipped: [] };
  for (const name of files) {
    const sql = await readFile(join(dir, name), 'utf8');
    const checksum = createHash('sha256').update(sql).digest('hex');
    await withTransaction(db, async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(727001)');
      const existing = await tx.query<{ checksum: string }>('SELECT checksum FROM schema_migrations WHERE name = $1', [name]);
      const row = existing.rows[0];
      if (row) {
        if (row.checksum !== checksum) throw new Error(`migration ${name} was edited after being applied`);
        result.skipped.push(name);
        return;
      }
      await tx.query(sql);
      await tx.query('INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)', [name, checksum]);
      result.applied.push(name);
    });
  }
  return result;
}
