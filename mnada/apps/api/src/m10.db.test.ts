import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appendAudit, verifyAuditChain, verifyAuditIncremental } from './audit.js';
import { withTransaction } from './db.js';
import { runIntegrity } from './integrity.js';
import { confirmStablecoinSetting, enterStablecoinSetting, stablecoinLimits } from './stablecoin-settings.js';
import { createTestDb, TEST_DB_URL } from './test-db.js';
import { admin1, admin2, ops } from './test-fixtures.js';

describe.skipIf(!TEST_DB_URL)('M10: incremental audit verification and approved stablecoin settings', () => {
  let pool: pg.Pool; let drop: () => Promise<void>;
  beforeAll(async () => { ({ pool, drop } = await createTestDb()); });
  afterAll(async () => { await drop(); });
  const add = (n: number, tag = 'e') => withTransaction(pool, async (tx) => { for (let i = 0; i < n; i++) await appendAudit(tx, { actorId: 'u', actorRole: null, action: `test.${tag}`, entityType: 't', entityId: String(i) }); });
  const tamper = async (sql: string, check: (c: pg.PoolClient) => Promise<void>) => {
    const c = await pool.connect();
    try { await c.query('BEGIN'); await c.query('ALTER TABLE audit_event DISABLE TRIGGER USER'); await c.query(sql); await check(c); } finally { await c.query('ROLLBACK'); c.release(); }
  };

  describe('audit chain checkpoints', () => {
    it('the first pass is a full pass; later passes read only what is new, in small pages', async () => {
      await add(25);
      const first = await verifyAuditIncremental(pool, { batch: 7 });
      expect(first).toMatchObject({ broken: null, checked: 25, mode: 'full' });
      expect((await verifyAuditIncremental(pool, { batch: 7 })).checked).toBe(0);      // nothing new
      await add(10);
      const next = await verifyAuditIncremental(pool, { batch: 7 });
      expect(next).toMatchObject({ broken: null, checked: 10, mode: 'incremental' });
      expect(await verifyAuditChain(pool, 4)).toBeNull();                              // paging does not change the answer
      expect((await pool.query('SELECT count(*)::int AS n FROM audit_checkpoint')).rows[0].n).toBe(2);
    });
    it('catches a tampered NEW event, and does not move the checkpoint past it', async () => {
      await add(5);
      await tamper("UPDATE audit_event SET payload = jsonb_set(payload, '{x}', '1') WHERE seq = (SELECT max(seq) FROM audit_event)", async (c) => {
        const r = await verifyAuditIncremental(c as never); expect(r.broken).not.toBeNull();
        expect((await c.query('SELECT max(seq) AS s FROM audit_checkpoint')).rows[0].s).not.toBe((await c.query('SELECT max(seq) AS s FROM audit_event')).rows[0].s);
      });
    });
    it('catches a changed event that a checkpoint vouched for', async () => {
      await verifyAuditIncremental(pool);
      await tamper('UPDATE audit_event SET entity_id = $$x$$ WHERE seq = (SELECT max(seq) FROM audit_checkpoint)', async (c) => {
        expect((await verifyAuditIncremental(c as never)).broken).not.toBeNull();
      });
    });
    it('the routine pass cannot see damage to an OLD event; the full pass does', async () => {
      await verifyAuditIncremental(pool); await add(3);
      await tamper("UPDATE audit_event SET payload = jsonb_set(payload, '{x}', '1') WHERE seq = (SELECT min(seq) FROM audit_event)", async (c) => {
        expect((await verifyAuditIncremental(c as never)).broken).toBeNull();                       // honest limit, documented
        expect((await verifyAuditIncremental(c as never, { full: true })).broken).not.toBeNull();   // which is why the worker runs a full pass daily
        expect(await verifyAuditChain(c as never)).not.toBeNull();
      });
    });
    it('the integrity report uses the incremental pass on request and says which it did', async () => {
      const inc = await runIntegrity(pool, { audit: 'incremental' }); const full = await runIntegrity(pool);
      expect(inc.checks.find((c) => c.name === 'audit_chain')!.note).toMatch(/new events|whole chain/);
      expect(full.checks.find((c) => c.name === 'audit_chain')!.note).toMatch(/^whole chain re-verified/);
      expect(inc.ok && full.ok).toBe(true);
    });
    it('checkpoints themselves cannot be changed or removed', async () => {
      await expect(pool.query('DELETE FROM audit_checkpoint')).rejects.toThrow(/append-only/);
      await expect(pool.query("UPDATE audit_checkpoint SET hash='x'")).rejects.toThrow(/append-only/);
    });
  });

  describe('stablecoin settings are two-person configuration', () => {
    const base = { maxDepegBps: 20, confirmSeconds: 600, validFrom: new Date(Date.now() - 1000), reason: 'tighter while the corridor is new' };
    it('with nothing approved, the deployment values (or the defaults) apply', async () => {
      expect(await stablecoinLimits({ db: pool })).toEqual({ maxDepegBps: 50, confirmSeconds: 900, source: 'deployment' });
      expect(await stablecoinLimits({ db: pool, stablecoinMaxDepegBps: 30, stablecoinConfirmSeconds: 300 })).toMatchObject({ maxDepegBps: 30, source: 'deployment' });
    });
    it('an entered but unconfirmed setting changes nothing; only administrators may enter; the same person cannot confirm', async () => {
      await expect(enterStablecoinSetting(pool, ops, base)).rejects.toThrow();
      const id = await enterStablecoinSetting(pool, admin1, base);
      expect((await stablecoinLimits({ db: pool })).source).toBe('deployment');
      await expect(confirmStablecoinSetting(pool, admin1, id)).rejects.toThrow(/check constraint|confirmed_by/);
      await confirmStablecoinSetting(pool, admin2, id);
      expect(await stablecoinLimits({ db: pool })).toEqual({ maxDepegBps: 20, confirmSeconds: 600, source: 'approved' });
    });
    it('a later confirmed setting replaces it; one not yet due does not; a setting cannot be edited or deleted', async () => {
      const later = await enterStablecoinSetting(pool, admin1, { ...base, maxDepegBps: 80, validFrom: new Date(Date.now() + 86_400_000), reason: 'wider from tomorrow' }); await confirmStablecoinSetting(pool, admin2, later);
      expect((await stablecoinLimits({ db: pool })).maxDepegBps).toBe(20);              // tomorrow's is not in force yet
      await expect(pool.query('UPDATE stablecoin_setting SET max_depeg_bps = 500')).rejects.toThrow(/cannot be edited/);
      await expect(pool.query('DELETE FROM stablecoin_setting')).rejects.toThrow(/never deleted/);
      await expect(enterStablecoinSetting(pool, admin1, { ...base, maxDepegBps: 900 })).rejects.toThrow();   // out of range
    });
  });
});
