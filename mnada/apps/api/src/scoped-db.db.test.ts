import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money } from '@mnada/shared';
import { closePools, type Db, withTransaction } from './db.js';

import { quoteIt, makeWorld, seedOnce, type World } from './test-fixtures.js';
import { createTestDb, TEST_DB_URL } from './test-db.js';
import { advance } from './settlement.js';
import { approvePayment, createPayment, getPaymentAs, transitionPaymentAs } from './payments.js';

/** No access: either the database says so, or the schema is not even visible to that login. Both are a refusal. */
const NO_ACCESS = /permission denied|does not exist/;

describe.skipIf(!TEST_DB_URL)('separate database logins for tenant and staff work', () => {
  let sys: pg.Pool; let drop: () => Promise<void>; let db: Db; let w: World; let schema = '';
  const tenantLogin = `mnada_t_${process.pid}`; const staffLogin = `mnada_s_${process.pid}`;
  const asUser = (user: string) => { const u = new URL(TEST_DB_URL!); u.username = user; u.password = 'login_pw_only'; return new pg.Pool({ connectionString: u.toString(), options: `-c search_path=${schema}`, max: 4 }); };

  beforeAll(async () => {
    ({ pool: sys, drop } = await createTestDb()); await seedOnce(sys);
    schema = (await sys.query<{ s: string }>('SELECT current_schema() AS s')).rows[0]!.s;
    w = await makeWorld(sys);
    await sys.query(`CREATE ROLE ${tenantLogin} LOGIN PASSWORD 'login_pw_only' NOINHERIT; GRANT mnada_app TO ${tenantLogin};`);
    await sys.query(`CREATE ROLE ${staffLogin} LOGIN PASSWORD 'login_pw_only' NOINHERIT; GRANT mnada_staff TO ${staffLogin};`);
    db = sys as Db; db.scoped = { tenant: asUser(tenantLogin), staff: asUser(staffLogin) };
  });
  afterAll(async () => { await closePools(db).catch(() => undefined); await drop().catch(() => undefined); const a = new pg.Pool({ connectionString: TEST_DB_URL }); await a.query(`DROP ROLE IF EXISTS ${tenantLogin}; DROP ROLE IF EXISTS ${staffLogin};`).catch(() => undefined); await a.end(); });

  it('the tenant login cannot become staff, and the staff login cannot become a tenant', async () => {
    await expect(db.scoped!.tenant!.query('SET ROLE mnada_staff')).rejects.toThrow(/permission denied to set role/);
    await expect(db.scoped!.staff!.query('SET ROLE mnada_app')).rejects.toThrow(/permission denied to set role/);
    // its own role is available, but only ever inside a transaction (as the application does), so nothing leaks to the next user of the connection
    await expect(withTransaction(db, async (tx) => (await tx.query('SELECT current_user')).rows[0].current_user, { kind: 'tenant', organisationId: w.orgId })).resolves.toBe('mnada_app');
  });
  it('the logins hold no privileges of their own: nothing is readable until the transaction takes its role', async () => {
    await expect(db.scoped!.tenant!.query('SELECT 1 FROM payment')).rejects.toThrow(NO_ACCESS);
    await expect(db.scoped!.staff!.query('SELECT 1 FROM ops_exception')).rejects.toThrow(NO_ACCESS);
    await expect(db.scoped!.tenant!.query('SELECT 1 FROM ledger_account')).rejects.toThrow(NO_ACCESS);
  });
  it('even inside a tenant transaction, attacker-chosen SQL cannot reach staff powers', async () => {
    await expect(withTransaction(db, async (tx) => { await tx.query('SET LOCAL ROLE mnada_staff'); }, { kind: 'tenant', organisationId: w.orgId })).rejects.toThrow(/permission denied to set role/);
    await expect(withTransaction(db, async (tx) => { await tx.query("SELECT set_config('app.scope','staff',true)"); await tx.query('SELECT 1 FROM ledger_account'); }, { kind: 'tenant', organisationId: w.orgId })).rejects.toThrow(NO_ACCESS);
    await expect(withTransaction(db, async (tx) => { await tx.query('RESET ROLE'); await tx.query('SELECT 1 FROM ledger_account'); }, { kind: 'tenant', organisationId: w.orgId })).rejects.toThrow(NO_ACCESS);
  });
  it('the whole application still works through them: create, approve, read, as tenants and staff', async () => {
    const p = (await createPayment(db, { principal: w.maker, organisationId: w.orgId, beneficiaryId: w.beneficiaryId, amount: money(1_000_000n, 'UGX'), sourceCountry: 'UG', destinationCountry: 'KE', rail: 'local_netting', idempotencyKey: 'scoped-1' })).value;
    await transitionPaymentAs(db, w.maker, { paymentId: p.id, to: 'SUBMITTED', idempotencyKey: 'scoped-2' });
    await sys.query("UPDATE payment SET state='SCREENING' WHERE id=$1", [p.id]);
    await quoteIt(sys, p.id);
    expect((await approvePayment(db, w.approver, { paymentId: p.id, idempotencyKey: 'scoped-3' })).value.state).toBe('APPROVED');
    expect((await getPaymentAs(db, w.maker, p.id)).state).toBe('APPROVED');
    void advance;
  });
});
