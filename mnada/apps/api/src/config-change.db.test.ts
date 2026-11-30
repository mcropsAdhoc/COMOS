import { generateKeyPair, SignJWT, type CryptoKey } from 'jose';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { evaluateAlerts } from './alerts.js';
import { buildApp } from './app.js';
import { createTestDb, TEST_DB_URL } from './test-db.js';
import { makeWorld, seedOnce, testKeys } from './test-fixtures.js';

describe.skipIf(!TEST_DB_URL)('direct configuration changes are logged, alerted and acknowledged', () => {
  let db: pg.Pool; let drop: () => Promise<void>; let app: ReturnType<typeof buildApp>; let priv: CryptoKey;
  const keys = { iss: 'https://idp.example.test', aud: 'mnada' };
  beforeAll(async () => {
    ({ pool: db, drop } = await createTestDb()); await seedOnce(db);
    const k = (await generateKeyPair('RS256')) as { privateKey: CryptoKey; publicKey: CryptoKey }; priv = k.privateKey;
    app = buildApp({ config: { MNADA_MODE: 'simulator', OIDC_ISSUER: keys.iss, OIDC_AUDIENCE: keys.aud, LOG_LEVEL: 'silent' }, db, keys: k.publicKey, fieldKeys: testKeys() }); await app.ready();
  });
  afterAll(async () => { await app.close(); await drop(); });
  const tok = (sub: string, role: string) => new SignJWT({ roles: [role], amr: ['pwd', 'mfa'] }).setProtectedHeader({ alg: 'RS256' }).setSubject(sub).setIssuer(keys.iss).setAudience(keys.aud).setIssuedAt().setExpirationTime('5m').sign(priv);
  const call = async (method: 'GET' | 'POST', url: string, t: string, body?: unknown) => app.inject({ method, url, headers: { authorization: `Bearer ${t}`, 'idempotency-key': `k-${Math.random()}`, 'content-type': 'application/json' }, ...(body ? { payload: JSON.stringify(body) } : {}) });
  const keysNow = async () => (await evaluateAlerts(db, new Date())).map((a) => a.key);

  it('the seed is the acknowledged starting point: no alert on a fresh system', async () => {
    expect(await keysNow()).not.toContain('config_changed_directly');
    expect((await db.query('SELECT count(*)::int AS n FROM config_change')).rows[0].n).toBeGreaterThan(0);        // the seed's rows were logged...
  });
  it('a direct change is logged with before and after, and raises the alert', async () => {
    await db.query("UPDATE rail_cost SET bps = 24 WHERE rail = 'bank'");
    await db.query("UPDATE partner SET licence_expiry = '2099-12-31' WHERE adapter_key = 'sim-bank-ug'");
    const r = (await db.query("SELECT operation, row_data_old->>'bps' AS old, row_data_new->>'bps' AS new, db_user FROM config_change WHERE table_name='rail_cost' ORDER BY id DESC LIMIT 1")).rows[0];
    expect(r).toMatchObject({ operation: 'UPDATE', old: '25', new: '24' }); expect(r.db_user).toBeTruthy();
    const alert = (await evaluateAlerts(db, new Date())).find((a) => a.key === 'config_changed_directly');
    expect(alert).toMatchObject({ severity: 'warning', runbook: 'docs/runbooks/config-change.md', detail: { tables: { rail_cost: 1, partner: 1 } } });
  });
  it('routine membership inserts made through the application do not alert (they are how users are added)', async () => {
    const before = (await db.query("SELECT count(*)::int AS n FROM config_change WHERE table_name='membership'")).rows[0].n;
    await makeWorld(db);                                                                                          // adds memberships through the real code path
    expect((await db.query("SELECT count(*)::int AS n FROM config_change WHERE table_name='membership'")).rows[0].n).toBeGreaterThan(before);   // logged...
    const tables = (await evaluateAlerts(db, new Date())).find((a) => a.key === 'config_changed_directly')!.detail.tables as Record<string, number>;
    expect(Object.keys(tables)).not.toContain('membership');                                                      // ...but not alerted
  });
  it('the log cannot be rewritten', async () => {
    await expect(db.query("UPDATE config_change SET row_data_new = '{}'")).rejects.toThrow(/append-only/);
    await expect(db.query('DELETE FROM config_change')).rejects.toThrow(/append-only/);
    await expect(db.query("UPDATE config_change_ack SET note = 'rewritten rewritten'")).rejects.toThrow(/append-only/);
  });
  it('only administrators and compliance can read it; only an administrator acknowledges, with a real note; then the alert clears', async () => {
    expect((await call('GET', '/v1/admin/config-changes', await tok('o', 'mnada_operations'))).statusCode).toBe(403);
    expect((await call('GET', '/v1/admin/config-changes', await tok('b', 'business_maker'))).statusCode).toBe(403);
    const list = await call('GET', '/v1/admin/config-changes', await tok('c', 'compliance_officer')); expect(list.statusCode).toBe(200);
    expect(list.json().items.some((i: { table_name: string; acknowledged: boolean }) => i.table_name === 'rail_cost' && !i.acknowledged)).toBe(true);
    expect((await call('POST', '/v1/admin/config-changes/acknowledge', await tok('c', 'compliance_officer'), { note: 'a long enough note' })).statusCode).toBe(403);
    expect((await call('POST', '/v1/admin/config-changes/acknowledge', await tok('a', 'administrator'), { note: 'short' })).statusCode).toBe(400);
    const ok = await call('POST', '/v1/admin/config-changes/acknowledge', await tok('a', 'administrator'), { note: 'route cost and licence renewal, ticket OPS-123' });
    expect(ok.statusCode).toBe(200); expect(await keysNow()).not.toContain('config_changed_directly');
    expect((await db.query("SELECT count(*)::int AS n FROM audit_event WHERE action='config_changes.acknowledged'")).rows[0].n).toBe(1);
    await db.query("UPDATE rail_cost SET bps = 25 WHERE rail = 'bank'");                                           // a NEW change alerts again
    expect(await keysNow()).toContain('config_changed_directly');
  });
});
