import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Checks on the deployment files that need no Docker daemon. They do not replace building the images (CI does that), but they catch the ordinary
 * ways these files rot: a setting nobody documented, a secret pasted into a compose file, an image run as root, a command that no longer exists.
 */
const ROOT = new URL('../../../', import.meta.url).pathname;
const read = (f: string) => readFileSync(join(ROOT, f), 'utf8');
const srcFiles = (dir: string): string[] => readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => e.isDirectory() ? srcFiles(join(dir, e.name)) : [join(dir, e.name)]);

describe('deployment files', () => {
  const env = read('.env.example'); const documented = new Set([...env.matchAll(/^#?\s*([A-Z][A-Z0-9_]+)=/gm)].map((m) => m[1]!));
  const used = new Set<string>();
  for (const f of [...srcFiles('apps/api/src'), ...srcFiles('apps/web/src')].filter((x) => /\.(ts|tsx)$/.test(x) && !/\.test\./.test(x))) {
    for (const m of readFileSync(join(ROOT, f), 'utf8').matchAll(/process\.env\.([A-Z][A-Z0-9_]+)/g)) used.add(m[1]!);
  }
  for (const m of read('apps/api/src/config.ts').matchAll(/^\s{2}([A-Z][A-Z0-9_]+): z\./gm)) used.add(m[1]!);
  for (const m of read('apps/api/src/worker-main.ts').matchAll(/every\('([A-Z_]+)'/g)) used.add(m[1]!);
  const internal = new Set(['NODE_ENV', 'REHEARSAL_LOG', 'PGPASSWORD']);

  it('every setting the code reads is documented in .env.example', () => {
    const missing = [...used].filter((k) => !documented.has(k) && !internal.has(k));
    expect(missing).toEqual([]);
  });
  it('.env.example documents nothing the code does not read (no stale settings)', () => {
    const stale = [...documented].filter((k) => !used.has(k));
    expect(stale).toEqual([]);
  });
  it('no secret value is set in .env.example except the labelled throwaway development ones', () => {
    for (const k of ['METRICS_TOKEN', 'ALERT_WEBHOOK_SECRET', 'ALERT_WEBHOOK_URL', 'BACKUP_PASSPHRASE_FILE', 'DATABASE_URL_TENANT', 'DATABASE_URL_STAFF']) expect(env).toMatch(new RegExp(`^${k}=$`, 'm'));
    expect(env).toMatch(/throwaway/i);
  });

  const images = ['Dockerfile', 'Dockerfile.web'];
  for (const f of images) {
    it(`${f} runs as a non-root user, pins a major version, and exposes one port`, () => {
      const t = read(f);
      expect(t).toMatch(/^USER node$/m); expect(t).not.toMatch(/:latest\b/); expect(t).toMatch(/^FROM node:22/m);
      expect(t.match(/^EXPOSE /gm)).toHaveLength(1);
      expect(t).not.toMatch(/ADD https?:|curl .*\|\s*(ba)?sh/);
    });
  }
  it('the API image has a health check that does not touch the database', () => {
    const t = read('Dockerfile'); expect(t).toMatch(/HEALTHCHECK/); expect(t).toMatch(/\/livez/);
  });
  it('the API image copies every workspace manifest the install needs', () => {
    const t = read('Dockerfile');
    for (const w of readdirSync(join(ROOT, 'packages')).concat(readdirSync(join(ROOT, 'apps')).map((a) => `../apps/${a}`))) {
      const dir = w.startsWith('../') ? w.slice(3) : `packages/${w}`;
      if (!existsSync(join(ROOT, dir, 'package.json'))) continue;
      expect(t, `${dir}/package.json is not copied before npm ci`).toContain(`${dir}/package.json`);
    }
  });

  const compose = read('docker-compose.yml');
  it('compose is development-only and says so; every service runs in simulator mode', () => {
    expect(compose).toMatch(/Local development only/); expect(compose).toMatch(/MOCK partners/); expect(compose).toMatch(/MOCK pager/);
    expect(compose).not.toMatch(/MNADA_MODE:\s*(testnet|live)/);
    for (const m of compose.matchAll(/MNADA_MODE:\s*(\S+)/g)) expect(m[1]).toBe('simulator');
  });
  it('compose holds no credential other than the throwaway database login and the labelled zero development key', () => {
    const secrets = [...compose.matchAll(/^\s+(\w*(?:PASSWORD|SECRET|TOKEN|KEY|PASSPHRASE)\w*):\s*(.+)$/gm)].map((m) => [m[1], m[2]!.trim()] as const);
    const allowed = ['POSTGRES_PASSWORD', 'FIELD_ENCRYPTION_KEY', 'FIELD_ENCRYPTION_KEY_ID', 'FIELD_ENCRYPTION_WRAPPED_KEYS', 'PARTNER_SECRET_UG', 'PARTNER_SECRET_KE', 'ALERT_WEBHOOK_SECRET', 'PARTNER_ENDPOINTS'];
    for (const [k] of secrets) expect(allowed, `${k} is set in compose`).toContain(k);
    for (const [k, v] of secrets) if (/^(PARTNER_SECRET_|ALERT_WEBHOOK_SECRET)/.test(k!)) expect(v!, `${k} must be an obvious mock value`).toMatch(/^mock-/);
    expect(compose).toMatch(/mnada_dev_only/); expect(compose).toMatch(/MOCK/);
  });
  it('every command compose runs exists in the source', () => {
    for (const m of compose.matchAll(/apps\/api\/dist\/([\w-]+)\.js/g)) expect(existsSync(join(ROOT, 'apps/api/src', `${m[1]}.ts`)), `${m[1]}.ts`).toBe(true);
    expect(existsSync(join(ROOT, 'apps/api/src/server.ts'))).toBe(true);
  });
  it('the database has a persistent volume and the long-running services restart', () => {
    expect(compose).toMatch(/pgdata:\/var\/lib\/postgresql\/data/); expect(compose.match(/restart: unless-stopped/g)!.length).toBeGreaterThanOrEqual(3);
  });
  it('CI builds the image and runs the browser tests', () => {
    const ci = readFileSync(join(ROOT, '../.github/workflows/mnada-ci.yml'), 'utf8');
    expect(ci).toMatch(/docker build/); expect(ci).toMatch(/npm run e2e/); expect(ci).toMatch(/npm audit|npm run check|npm test/);
  });
});
