import pg from 'pg';
import { metrics } from './metrics.js';

/**
 * The system pool (migrations, the worker, tests) may carry two more pools: one whose login is a member of the tenant role
 * ONLY, one of the staff role ONLY. A transaction scoped to a tenant then runs on the tenant login, and `SET ROLE` to anything
 * wider is refused by the database. Without them (development) one login does everything and the role switch is a convention.
 */
export type Db = pg.Pool & { scoped?: { tenant?: pg.Pool; staff?: pg.Pool } };
export type Queryable = Pick<pg.Pool | pg.PoolClient, 'query'>;

// bigint columns come back as strings by default; keep them as strings and convert explicitly.
export function createPool(connectionString: string): Db {
  return new pg.Pool({ connectionString, max: 10 });
}

/** The system pool, with separate-login pools attached for tenant and staff transactions. */
export function createScopedPools(urls: { system: string; tenant: string; staff: string }, max = 10): Db {
  const db: Db = new pg.Pool({ connectionString: urls.system, max });
  db.scoped = { tenant: new pg.Pool({ connectionString: urls.tenant, max }), staff: new pg.Pool({ connectionString: urls.staff, max }) };
  return db;
}

export async function closePools(db: Db): Promise<void> {
  await Promise.all([db.scoped?.tenant?.end(), db.scoped?.staff?.end()]);
  await db.end();
}

/**
 * Tenant scope (plan §9): the transaction runs as the restricted `mnada_app` role with row-level security
 * keyed on the organisation, so a bug in application code still cannot read another tenant's rows.
 * No scope = the connecting role (migrations, tests, system jobs).
 */
export type Scope = { kind: 'tenant'; organisationId: string } | { kind: 'staff' };

const TRANSIENT = new Set(['40P01', '40001']);   // deadlock detected, serialization failure: the database aborted us so another could proceed

/**
 * Runs `fn` in a transaction. If the database aborts it as a deadlock or serialization failure (which concurrent work legitimately
 * causes) it is run again, up to four times, after a short random pause. Nothing inside `fn` may do anything the database cannot
 * undo (partner calls happen outside, by design), so a retry is always safe.
 */
export async function withTransaction<T>(db: Db, fn: (tx: pg.PoolClient) => Promise<T>, scope?: Scope): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try { return await runOnce(db, fn, scope); }
    catch (e) {
      const code = (e as { code?: string }).code;
      if (!code || !TRANSIENT.has(code) || attempt >= 4) throw e;
      metrics.inc('mnada_db_transaction_retries_total', 'Transactions run again after the database aborted them', { reason: code === '40P01' ? 'deadlock' : 'serialization' });
      await new Promise((r) => setTimeout(r, 5 + Math.random() * 25 * attempt));
    }
  }
}

async function runOnce<T>(db: Db, fn: (tx: pg.PoolClient) => Promise<T>, scope?: Scope): Promise<T> {
  const client = await (scope ? (db.scoped?.[scope.kind] ?? db) : db).connect();
  try {
    await client.query('BEGIN');
    if (scope) {
      // Tenants run as the minimal role; staff as a broader one. Neither can do what the connecting (owner) role can.
      await client.query(scope.kind === 'tenant' ? 'SET LOCAL ROLE mnada_app' : 'SET LOCAL ROLE mnada_staff');
      await client.query("SELECT set_config('app.scope', $1, true), set_config('app.org_id', $2, true)",
        [scope.kind, scope.kind === 'tenant' ? scope.organisationId : '']);
    }
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
