import pg from 'pg';

export type Db = pg.Pool;
export type Queryable = Pick<pg.Pool | pg.PoolClient, 'query'>;

// bigint columns come back as strings by default; keep them as strings and convert explicitly.
export function createPool(connectionString: string): Db {
  return new pg.Pool({ connectionString, max: 10 });
}

/**
 * Tenant scope (plan §9): the transaction runs as the restricted `mnada_app` role with row-level security
 * keyed on the organisation, so a bug in application code still cannot read another tenant's rows.
 * No scope = the connecting role (migrations, tests, system jobs).
 */
export type Scope = { kind: 'tenant'; organisationId: string } | { kind: 'staff' };

export async function withTransaction<T>(db: Db, fn: (tx: pg.PoolClient) => Promise<T>, scope?: Scope): Promise<T> {
  const client = await db.connect();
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
