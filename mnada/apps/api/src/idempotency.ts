import { createHash } from 'node:crypto';
import type pg from 'pg';
import { type Db, type Scope, withTransaction } from './db.js';

export class IdempotencyConflictError extends Error {
  constructor(scope: string, key: string) {
    super(`idempotency key ${key} was already used in ${scope} with a different request`);
    this.name = 'IdempotencyConflictError';
  }
}

function canonical(v: unknown): string {
  if (typeof v === 'bigint') return JSON.stringify(`${v}n`);
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    return `{${Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

export const requestHash = (request: unknown): string => createHash('sha256').update(canonical(request)).digest('hex');

export interface IdempotentResult<T> {
  value: T;
  replayed: boolean;
}

/**
 * Runs `fn` at most once per (scope, key). The key row is inserted first in the same transaction, so a
 * concurrent duplicate blocks on the unique index until the first commits, then replays the stored response.
 * Same key with a different request is a conflict. If `fn` throws, everything (including the key) rolls back,
 * so the caller may retry with the same key. `T` must be JSON-serialisable.
 */
export async function idempotent<T>(
  db: Db,
  scope: string,
  key: string,
  request: unknown,
  fn: (tx: pg.PoolClient) => Promise<T>,
  txScope?: Scope,
): Promise<IdempotentResult<T>> {
  if (!key || key.length > 200) throw new Error('an idempotency key of 1-200 characters is required');
  const hash = requestHash(request);
  return withTransaction(db, async (tx) => {
    const org = txScope?.kind === 'tenant' ? txScope.organisationId : null;
    const ins = await tx.query('INSERT INTO idempotency_record (scope, key, request_hash, organisation_id) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [scope, key, hash, org]);
    if (ins.rowCount === 0) {
      const ex = await tx.query<{ request_hash: string; response: T | null }>('SELECT request_hash, response FROM idempotency_record WHERE scope=$1 AND key=$2', [scope, key]);
      const row = ex.rows[0]!;
      if (row.request_hash !== hash) throw new IdempotencyConflictError(scope, key);
      return { value: row.response as T, replayed: true };
    }
    const value = await fn(tx);
    await tx.query('UPDATE idempotency_record SET response=$3 WHERE scope=$1 AND key=$2', [scope, key, JSON.stringify(value ?? null)]);
    return { value, replayed: false };
  }, txScope);
}
