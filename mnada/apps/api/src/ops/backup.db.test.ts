import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { backupDatabase, restoreDrill } from './backup.js';
import { TEST_DB_URL } from '../test-db.js';
import { createFlowHarness } from '../test-flows.js';
import type { Db } from '../db.js';

const MIGRATIONS = new URL('../../../../db/migrations', import.meta.url).pathname;
const admin = () => { const u = new URL(TEST_DB_URL!); u.pathname = '/postgres'; return u.toString(); };

describe.skipIf(!TEST_DB_URL)('backups and the restore drill', () => {
  let h: Awaited<ReturnType<typeof createFlowHarness>>; let dir = ''; let schema = ''; let passfile = '';
  beforeAll(async () => {
    h = await createFlowHarness(); dir = await mkdtemp(join(tmpdir(), 'mnada-drill-'));
    schema = (await h.db.query<{ s: string }>('SELECT current_schema() AS s')).rows[0]!.s;
    passfile = join(dir, 'passphrase'); await writeFile(passfile, 'a-long-random-backup-passphrase-for-tests-only\n', { mode: 0o600 });
    await h.pay('ugke', 10_000_000n); await h.pay('keug', 45_000_000n); await h.net(); await h.settleAll();   // real activity: payments, a netting batch, a residual transfer
  });
  afterAll(async () => { h.restoreRates(); await h.drop(); await rm(dir, { recursive: true, force: true }); });
  const drill = (extra: Partial<Parameters<typeof restoreDrill>[0]> = {}) => restoreDrill({ sourceUrl: TEST_DB_URL!, adminUrl: admin(), schema, workDir: dir, migrationsDir: MIGRATIONS, record: h.db as Db, ...extra });
  const scratchDatabases = async () => { const a = new pg.Pool({ connectionString: admin() }); try { return (await a.query("SELECT datname FROM pg_database WHERE datname LIKE 'mnada_drill_%'")).rows.length; } finally { await a.end(); } };

  it('a plain backup is restored, checked and compared with the source: it passes, and the scratch database is gone', async () => {
    const r = await drill();
    expect(r.reason).toBeUndefined(); expect(r.ok).toBe(true);
    expect(r.steps.map((s) => s.step)).toEqual(['back up', 'verify the file against its checksum', 'create a scratch database', 'restore', 'check the restored books', 'compare row counts with the source']);
    expect(r.integrity!.ok).toBe(true); expect(r.integrity!.checks.length).toBeGreaterThanOrEqual(12);
    expect(r.rowCounts!.payment!.restored).toBe(r.rowCounts!.payment!.source); expect(r.rowCounts!.payment!.source).toBeGreaterThanOrEqual(2);
    expect(r.rowCounts!.entry!.restored).toBe(r.rowCounts!.entry!.source); expect(r.rowCounts!.audit_event!.source).toBeGreaterThan(20);
    expect(r.restoreMs).toBeGreaterThan(0);
    expect(await scratchDatabases()).toBe(0);
  });

  it('an encrypted backup is unreadable without the passphrase and restores with it', async () => {
    const out = join(dir, 'enc.dump.enc');
    const b = await backupDatabase({ url: TEST_DB_URL!, schema, outFile: out, passphraseFile: passfile });
    expect(b.encrypted).toBe(true);
    const bytes = await readFile(out);
    expect(bytes.subarray(0, 8).toString('latin1')).toBe('Salted__');                    // openssl's header: not a pg_dump file
    expect(bytes.toString('latin1')).not.toContain('PGDMP'); expect(bytes.toString('latin1')).not.toContain('customer_funds');
    const ok = await drill({ backupFile: out, passphraseFile: passfile });
    expect(ok.ok).toBe(true); expect(ok.steps.map((s) => s.step)).toContain('decrypt');
    const wrong = join(dir, 'wrong'); await writeFile(wrong, 'not-the-passphrase-at-all-nope\n');
    const bad = await drill({ backupFile: out, passphraseFile: wrong });
    expect(bad.ok).toBe(false); expect(bad.steps.find((s) => !s.ok)!.step).toBe('decrypt');
    expect(await scratchDatabases()).toBe(0);
    const full = await drill({ passphraseFile: passfile });                              // the whole drill with encryption, start to finish
    expect(full.ok).toBe(true); expect(full.backup!.encrypted).toBe(true);
  });

  it('a backup file that was altered after it was written is refused before anything is restored', async () => {
    const out = join(dir, 'altered.dump');
    await backupDatabase({ url: TEST_DB_URL!, schema, outFile: out });
    const bytes = await readFile(out); bytes[Math.floor(bytes.length / 2)] = (bytes[Math.floor(bytes.length / 2)]! + 1) % 256; await writeFile(out, bytes);
    const r = await drill({ backupFile: out });
    expect(r.ok).toBe(false); expect(r.reason).toMatch(/does not match its checksum/);
    expect(r.steps.map((s) => s.step)).not.toContain('restore');
  });
  it('a missing checksum is a failure, not a pass', async () => {
    const out = join(dir, 'nosum.dump'); await backupDatabase({ url: TEST_DB_URL!, schema, outFile: out }); await rm(`${out}.sha256`);
    expect((await drill({ backupFile: out })).ok).toBe(false);
  });
  it('a truncated backup fails at the restore step', async () => {
    const out = join(dir, 'short.dump'); await backupDatabase({ url: TEST_DB_URL!, schema, outFile: out });
    const bytes = await readFile(out); await writeFile(out, bytes.subarray(0, Math.floor(bytes.length * 0.6)));
    const { createHash } = await import('node:crypto'); await writeFile(`${out}.sha256`, `${createHash('sha256').update(await readFile(out)).digest('hex')}  short.dump\n`);   // a careless re-checksum does not make it restorable
    const r = await drill({ backupFile: out });
    expect(r.ok).toBe(false); expect(r.steps.find((s) => !s.ok)!.step).toBe('restore'); expect(await scratchDatabases()).toBe(0);
  });

  it('a backup of damaged books restores fine and then FAILS the check: the drill answers "can we trust this?", not just "does it load?"', async () => {
    const c = await h.db.connect();
    try {
      await c.query('BEGIN'); await c.query('ALTER TABLE ledger_balance DISABLE TRIGGER USER');
      await c.query("UPDATE ledger_balance SET balance = balance + 7 WHERE account_id = (SELECT id FROM ledger_account WHERE code = 'fee_income:UGX')");
      await c.query('COMMIT');
      const r = await drill();
      expect(r.ok).toBe(false); expect(r.reason).toMatch(/restored data failed: stored_balances_match_entries/);
      expect(r.integrity!.checks.find((x) => x.name === 'stored_balances_match_entries')!.ok).toBe(false);
    } finally {
      await c.query("UPDATE ledger_balance SET balance = balance - 7 WHERE account_id = (SELECT id FROM ledger_account WHERE code = 'fee_income:UGX')");
      await c.query('ALTER TABLE ledger_balance ENABLE TRIGGER USER'); c.release();
    }
    expect((await drill()).ok).toBe(true);
  });

  it('every drill is written down as evidence, passing or failing, and only recent passing ones count towards go-live', async () => {
    const rows = (await h.db.query("SELECT ok, details FROM drill_run WHERE kind = 'restore_drill' ORDER BY at")).rows;
    expect(rows.length).toBeGreaterThanOrEqual(6); expect(rows.some((r) => r.ok)).toBe(true); expect(rows.some((r) => !r.ok)).toBe(true);
    expect(rows.find((r) => !r.ok)!.details.reason).toBeTruthy();
    expect(JSON.stringify(rows)).not.toContain('passphrase');
  });
});
