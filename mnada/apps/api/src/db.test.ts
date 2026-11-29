import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CURRENCIES } from '@mnada/shared';
import { appendAudit, verifyAuditChain } from './audit.js';
import { withTransaction } from './db.js';
import { migrate } from './migrate.js';

// Runs only when TEST_DATABASE_URL points at a disposable Postgres.
const url = process.env.TEST_DATABASE_URL;
const dir = fileURLToPath(new URL('../../../db/migrations', import.meta.url));

describe.skipIf(!url)('database (migrations, audit log, currency table)', () => {
  const schema = `t_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;

  beforeAll(async () => {
    const admin = new pg.Pool({ connectionString: url });
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.end();
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 5 });
  });
  afterAll(async () => {
    await pool.end();
    const admin = new pg.Pool({ connectionString: url });
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });

  it('applies migrations once and is idempotent', async () => {
    const first = await migrate(pool, dir);
    expect(first.applied).toContain('0001_foundations.sql');
    const second = await migrate(pool, dir);
    expect(second.applied).toEqual([]);
    expect(second.skipped).toContain('0001_foundations.sql');
  });

  it('currency table matches the TypeScript table', async () => {
    const rows = await pool.query<{ code: string; decimals: number }>('SELECT code, decimals FROM currency ORDER BY code');
    const fromDb = Object.fromEntries(rows.rows.map((r) => [r.code, r.decimals]));
    const fromTs = Object.fromEntries(Object.entries(CURRENCIES).map(([c, v]) => [c, v.decimals]));
    expect(fromDb).toEqual(fromTs);
  });

  it('audit events chain, redact personal data, and verify', async () => {
    await withTransaction(pool, async (tx) => {
      await appendAudit(tx, { actorId: 'u1', actorRole: 'business_maker', action: 'payment.create', entityType: 'payment', entityId: 'p1', payload: { amount: '100', account_number: '0123456789' } });
      await appendAudit(tx, { actorId: 'u2', actorRole: 'business_approver', action: 'payment.approve', entityType: 'payment', entityId: 'p1' });
    });
    const rows = await pool.query('SELECT payload, prev_hash, hash FROM audit_event ORDER BY seq');
    expect(rows.rows[0].payload.account_number).toBe('[redacted]');
    expect(rows.rows[1].prev_hash).toBe(rows.rows[0].hash);
    expect(await verifyAuditChain(pool)).toBeNull();
  });

  it('audit rows cannot be updated, deleted or truncated', async () => {
    await expect(pool.query("UPDATE audit_event SET action = 'x'")).rejects.toThrow(/append-only/);
    await expect(pool.query('DELETE FROM audit_event')).rejects.toThrow(/append-only/);
    await expect(pool.query('TRUNCATE audit_event')).rejects.toThrow(/append-only/);
  });

  it('concurrent appends never fork the chain', async () => {
    await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        withTransaction(pool, (tx) => appendAudit(tx, { actorId: null, actorRole: null, action: 'test.concurrent', entityType: 't', entityId: String(i) })),
      ),
    );
    expect(await verifyAuditChain(pool)).toBeNull();
  });

  it('a rolled-back transaction leaves no audit event', async () => {
    const before = (await pool.query('SELECT count(*)::int AS n FROM audit_event')).rows[0].n;
    await expect(withTransaction(pool, async (tx) => {
      await appendAudit(tx, { actorId: null, actorRole: null, action: 'x', entityType: 't', entityId: 'r' });
      throw new Error('boom');
    })).rejects.toThrow('boom');
    expect((await pool.query('SELECT count(*)::int AS n FROM audit_event')).rows[0].n).toBe(before);
  });
});
