import { fileURLToPath } from 'node:url';
import { createPool } from '../db.js';
import { backupDatabase, restoreDrill } from './backup.js';

// usage: backup | drill     (DATABASE_URL, ADMIN_DATABASE_URL, BACKUP_DIR, BACKUP_PASSPHRASE_FILE)
const cmd = process.argv[2];
const url = process.env.DATABASE_URL; if (!url) throw new Error('DATABASE_URL is required');
const dir = process.env.BACKUP_DIR ?? './backups'; const pass = process.env.BACKUP_PASSPHRASE_FILE;
if (cmd === 'backup') {
  const r = await backupDatabase({ url, outFile: `${dir}/mnada-${new Date().toISOString().replace(/[:.]/g, '-')}.dump${pass ? '.enc' : ''}`, ...(pass ? { passphraseFile: pass } : {}) });
  console.log(`backup written: ${r.file} (${r.bytes} bytes, sha256 ${r.sha256}, ${r.encrypted ? 'encrypted' : 'NOT encrypted: set BACKUP_PASSPHRASE_FILE'})`);
} else if (cmd === 'drill') {
  const admin = process.env.ADMIN_DATABASE_URL ?? (() => { const u = new URL(url); u.pathname = '/postgres'; return u.toString(); })();
  const db = createPool(url);
  try {
    const r = await restoreDrill({ sourceUrl: url, adminUrl: admin, workDir: dir, migrationsDir: fileURLToPath(new URL('../../../../db/migrations', import.meta.url)), record: db, ...(pass ? { passphraseFile: pass } : {}) });
    for (const s of r.steps) console.log(`${s.ok ? 'ok  ' : 'FAIL'} ${s.step} (${s.ms} ms)${s.detail ? `: ${s.detail}` : ''}`);
    console.log(r.ok ? `RESTORE DRILL PASSED in ${r.totalMs} ms (restore itself ${r.restoreMs} ms)` : `RESTORE DRILL FAILED: ${r.reason}`);
    process.exitCode = r.ok ? 0 : 1;
  } finally { await db.end(); }
} else { console.error('usage: backup | drill'); process.exitCode = 2; }
