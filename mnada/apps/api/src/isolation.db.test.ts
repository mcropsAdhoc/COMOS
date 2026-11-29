import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money } from '@mnada/shared';
import { withTransaction } from './db.js';
import { createPayment } from './payments.js';
import { createTestDb, TEST_DB_URL } from './test-db.js';
import { makeWorld, seedOnce, uniq, type World } from './test-fixtures.js';

describe.skipIf(!TEST_DB_URL)('least privilege: what a tenant, and staff, can reach in the database', () => {
  let db: pg.Pool; let drop: () => Promise<void>; let a: World; let b: World;
  beforeAll(async () => { ({ pool: db, drop } = await createTestDb()); await seedOnce(db); a = await makeWorld(db); b = await makeWorld(db); });
  afterAll(async () => { await drop(); });
  const tenant = <T>(w: World, fn: (c: pg.PoolClient) => Promise<T>) => withTransaction(db, fn, { kind: 'tenant', organisationId: w.orgId });
  const staff = <T>(fn: (c: pg.PoolClient) => Promise<T>) => withTransaction(db, fn, { kind: 'staff' });
  const mk = async (w: World) => (await createPayment(db, { principal: w.maker, organisationId: w.orgId, beneficiaryId: w.beneficiaryId, amount: money(1_000_000n, 'UGX'),
    sourceCountry: 'UG', destinationCountry: 'KE', rail: 'local_netting', idempotencyKey: uniq('k') })).value;

  it.each([
    'ledger_account', 'ledger_balance', 'journal', 'entry', 'pool_account', 'ops_exception', 'webhook_event', 'settlement_transfer', 'netting_batch',
    'netting_item', 'statement_line', 'statement_import', 'partner_account', 'fee_schedule', 'screening_result', 'rail_cost', 'app_user', 'rail_transfer',
  ])('a tenant cannot read %s', async (table) => {
    await expect(tenant(a, (c) => c.query(`SELECT * FROM ${table} LIMIT 1`))).rejects.toThrow(/permission denied/);
  });

  it('a tenant can read outbox keys but never payloads, and approvals but never their evidence', async () => {
    await mk(a);
    await expect(tenant(a, (c) => c.query('SELECT dedupe_key FROM outbox LIMIT 1'))).resolves.toBeDefined();
    await expect(tenant(a, (c) => c.query('SELECT payload FROM outbox LIMIT 1'))).rejects.toThrow(/permission denied/);
    await expect(tenant(a, (c) => c.query('SELECT country, rail, valid_to FROM approval'))).resolves.toBeDefined();
    await expect(tenant(a, (c) => c.query('SELECT evidence_file FROM approval'))).rejects.toThrow(/permission denied/);
  });

  it('idempotency records, reservations and limits are isolated per organisation', async () => {
    await mk(a); await mk(b);
    const mine = await tenant(a, (c) => c.query<{ organisation_id: string }>('SELECT organisation_id FROM idempotency_record'));
    expect(mine.rowCount).toBeGreaterThan(0);
    expect(mine.rows.every((r) => r.organisation_id === a.orgId)).toBe(true);
    const limits = await tenant(a, (c) => c.query('SELECT l.membership_id FROM membership_limit l JOIN membership m ON m.id = l.membership_id WHERE m.organisation_id <> $1', [a.orgId]));
    expect(limits.rowCount).toBe(0);
    expect((await tenant(a, (c) => c.query('SELECT 1 FROM membership_limit'))).rowCount).toBe(4);   // maker + approver, UGX + KES
    expect((await tenant(a, (c) => c.query('SELECT 1 FROM reservation'))).rowCount).toBe(0);
  });

  it('a tenant cannot change configuration, write ledger entries, or touch the exception queue', async () => {
    for (const sql of ["UPDATE corridor SET enabled = true", "UPDATE feature_flag SET enabled = true", "UPDATE partner SET name = 'x'",
      "INSERT INTO ops_exception (kind, dedupe_key) VALUES ('x','y')", "INSERT INTO fee_schedule (bps, valid_from, entered_by) VALUES (1, now(), 'x')"]) {
      await expect(tenant(a, (c) => c.query(sql))).rejects.toThrow(/permission denied/);
    }
  });

  it('staff can work across tenants and see the operational tables, but still cannot change configuration or break append-only rules', async () => {
    expect((await staff((c) => c.query('SELECT 1 FROM payment'))).rowCount).toBeGreaterThanOrEqual(2);
    await expect(staff((c) => c.query('SELECT 1 FROM ops_exception'))).resolves.toBeDefined();
    await expect(staff((c) => c.query('SELECT 1 FROM statement_line'))).resolves.toBeDefined();
    for (const sql of ["UPDATE corridor SET enabled = true", "UPDATE feature_flag SET enabled = true", "UPDATE rail_cost SET bps = 0", 'DELETE FROM payment', 'DELETE FROM journal']) {
      await expect(staff((c) => c.query(sql))).rejects.toThrow(/permission denied/);
    }
  });

  it('flipping the scope setting grants no table access (the grants, not the setting, are the boundary)', async () => {
    await expect(tenant(a, (c) => c.query("SELECT set_config('app.scope', 'staff', true)").then(() => c.query('SELECT 1 FROM ledger_account')))).rejects.toThrow(/permission denied/);
    // It does widen what RLS shows on the tables a tenant may read, which is why tenant and staff need separate database logins in
    // production (M6): the role switch below succeeds here because ONE login is a member of both roles. Recorded in decision 0006.
    await expect(tenant(a, (c) => c.query('SET ROLE mnada_staff'))).resolves.toBeDefined();
  });
});
