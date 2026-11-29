import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import pg from 'pg';
import { type Db } from '../db.js';
import { runIntegrity, type IntegrityReport } from '../integrity.js';

const run = promisify(execFile);

/** A connection string taken apart, so the password travels in the environment and never on a command line others can read. */
function parts(url: string) {
  const u = new URL(url);
  return { host: u.hostname, port: u.port || '5432', user: decodeURIComponent(u.username), db: u.pathname.slice(1), env: { ...process.env, PGPASSWORD: decodeURIComponent(u.password) } };
}
const sha256 = (file: string) => new Promise<string>((res, rej) => { const h = createHash('sha256'); createReadStream(file).on('data', (d) => h.update(d)).on('end', () => res(h.digest('hex'))).on('error', rej); });

export interface BackupResult { file: string; sha256: string; bytes: number; encrypted: boolean; durationMs: number }

/**
 * A logical backup (pg_dump, custom format), optionally encrypted with a passphrase held in a file, with a checksum written beside it.
 * Production also needs continuous WAL archiving for point-in-time recovery: a nightly dump alone loses up to a day (see docs/runbooks/backup-restore.md).
 */
export async function backupDatabase(o: { url: string; schema?: string; outFile: string; passphraseFile?: string }): Promise<BackupResult> {
  const t0 = Date.now(); const c = parts(o.url);
  await mkdir(join(o.outFile, '..'), { recursive: true });
  const plain = o.passphraseFile ? `${o.outFile}.plain-${randomBytes(4).toString('hex')}` : o.outFile;
  await run('pg_dump', ['--format=custom', '--no-owner', '-h', c.host, '-p', c.port, '-U', c.user, '-d', c.db, ...(o.schema ? ['--schema', o.schema] : []), '--file', plain], { env: c.env });
  if (o.passphraseFile) {
    await run('openssl', ['enc', '-aes-256-cbc', '-pbkdf2', '-iter', '600000', '-salt', '-pass', `file:${o.passphraseFile}`, '-in', plain, '-out', o.outFile]);
    await rm(plain);                                                       // the readable copy never stays on disk
  }
  const digest = await sha256(o.outFile);
  await writeFile(`${o.outFile}.sha256`, `${digest}  ${o.outFile.split('/').pop()}\n`);
  return { file: o.outFile, sha256: digest, bytes: (await stat(o.outFile)).size, encrypted: !!o.passphraseFile, durationMs: Date.now() - t0 };
}

const COUNTED = ['payment', 'quote', 'journal', 'entry', 'ledger_account', 'ledger_balance', 'audit_event', 'rail_transfer', 'reservation', 'netting_batch', 'statement_line', 'organisation', 'beneficiary', 'outbox', 'ops_exception'];

export interface DrillReport {
  ok: boolean; reason?: string; steps: Array<{ step: string; ok: boolean; ms: number; detail?: string }>;
  backup?: BackupResult; restoreMs?: number; totalMs: number; integrity?: IntegrityReport; rowCounts?: Record<string, { source: number; restored: number }>;
}

/**
 * Proves a backup can be restored, not merely that one exists. Restores into a scratch database (always dropped), then asks the restored
 * data the same questions the live system is asked every day: do the journals balance, do the balances rebuild, is the audit chain intact,
 * does every paid payment have its money trail. Fails loudly if the file was altered, the key is wrong, or the restored books do not hold.
 */
export async function restoreDrill(o: { sourceUrl: string; adminUrl: string; schema?: string; workDir: string; passphraseFile?: string; migrationsDir?: string; record?: Db; backupFile?: string }): Promise<DrillReport> {
  const t0 = Date.now(); const steps: DrillReport['steps'] = [];
  const report: DrillReport = { ok: false, steps, totalMs: 0 };
  const step = async <T>(name: string, fn: () => Promise<T>): Promise<T> => { const s = Date.now(); try { const r = await fn(); steps.push({ step: name, ok: true, ms: Date.now() - s }); return r; } catch (e) { steps.push({ step: name, ok: false, ms: Date.now() - s, detail: e instanceof Error ? e.message.split('\n')[0]! : String(e) }); throw e; } };
  const scratch = `mnada_drill_${Date.now()}_${randomBytes(3).toString('hex')}`;
  const admin = new pg.Pool({ connectionString: o.adminUrl, max: 1 });
  let scratchPool: pg.Pool | undefined; let decrypted: string | undefined;
  try {
    await mkdir(o.workDir, { recursive: true });
    const backup = o.backupFile
      ? { file: o.backupFile, sha256: '', bytes: (await stat(o.backupFile)).size, encrypted: !!o.passphraseFile, durationMs: 0 }
      : await step('back up', () => backupDatabase({ url: o.sourceUrl, ...(o.schema ? { schema: o.schema } : {}), outFile: join(o.workDir, `drill-${Date.now()}.dump${o.passphraseFile ? '.enc' : ''}`), ...(o.passphraseFile ? { passphraseFile: o.passphraseFile } : {}) }));
    report.backup = backup;
    await step('verify the file against its checksum', async () => {
      const want = (await readFile(`${backup.file}.sha256`, 'utf8')).split(/\s+/)[0]; const got = await sha256(backup.file);
      if (want !== got) throw new Error('the backup file does not match its checksum: it was altered or damaged after it was written');
    });
    let restoreFrom = backup.file;
    if (o.passphraseFile) {
      decrypted = join(o.workDir, `decrypted-${randomBytes(4).toString('hex')}.dump`);
      await step('decrypt', () => run('openssl', ['enc', '-d', '-aes-256-cbc', '-pbkdf2', '-iter', '600000', '-pass', `file:${o.passphraseFile}`, '-in', backup.file, '-out', decrypted!]).then(() => undefined));
      restoreFrom = decrypted;
    }
    await step('create a scratch database', () => admin.query(`CREATE DATABASE ${scratch}`));
    const c = parts(o.adminUrl);
    const r0 = Date.now();
    await step('restore', () => run('pg_restore', ['--no-owner', '--exit-on-error', '-h', c.host, '-p', c.port, '-U', c.user, '-d', scratch, restoreFrom], { env: c.env }));
    report.restoreMs = Date.now() - r0;

    const u = new URL(o.adminUrl); u.pathname = `/${scratch}`;
    scratchPool = new pg.Pool({ connectionString: u.toString(), max: 2, ...(o.schema ? { options: `-c search_path=${o.schema}` } : {}) });
    scratchPool.on('error', () => undefined);   // the scratch database is dropped with FORCE at the end; an idle connection being cut then is expected, not a failure
    await step('check the restored books', async () => {
      const r = await runIntegrity(scratchPool as Db, o.migrationsDir ? { migrationsDir: o.migrationsDir } : {});
      report.integrity = r;                                                      // kept even when it fails, so the report says what was wrong
      if (!r.ok) throw new Error(`restored data failed: ${r.checks.filter((x) => !x.ok).map((x) => x.name).join(', ')}`);
    });

    const source = new pg.Pool({ connectionString: o.sourceUrl, max: 1, ...(o.schema ? { options: `-c search_path=${o.schema}` } : {}) });
    try {
      report.rowCounts = {};
      for (const t of COUNTED) {
        const [a, b] = await Promise.all([source.query(`SELECT count(*)::int AS n FROM ${t}`), scratchPool.query(`SELECT count(*)::int AS n FROM ${t}`)]);
        report.rowCounts[t] = { source: a.rows[0].n, restored: b.rows[0].n };
      }
    } finally { await source.end(); }
    await step('compare row counts with the source', async () => {
      const diff = Object.entries(report.rowCounts!).filter(([, v]) => v.restored < v.source).map(([k, v]) => `${k}: ${v.restored}/${v.source}`);
      if (diff.length) throw new Error(`rows missing after restore: ${diff.join(', ')}`);
    });
    report.ok = true;
  } catch (e) {
    report.reason = e instanceof Error ? e.message.split('\n')[0]! : String(e);
  } finally {
    if (scratchPool) await scratchPool.end().catch(() => undefined);
    await admin.query(`DROP DATABASE IF EXISTS ${scratch} WITH (FORCE)`).catch(() => undefined);   // the scratch copy never outlives the drill
    await admin.end().catch(() => undefined);
    if (decrypted) await rm(decrypted, { force: true });
    report.totalMs = Date.now() - t0;
  }
  if (o.record) await o.record.query('INSERT INTO drill_run (kind, ok, details) VALUES ($1,$2,$3)', ['restore_drill', report.ok, JSON.stringify({ reason: report.reason ?? null, totalMs: report.totalMs, restoreMs: report.restoreMs ?? null, bytes: report.backup?.bytes ?? null, encrypted: report.backup?.encrypted ?? null, steps: report.steps.map((s) => ({ step: s.step, ok: s.ok, ms: s.ms })) })]);
  return report;
}
