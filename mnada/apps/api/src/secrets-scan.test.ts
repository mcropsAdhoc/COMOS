import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const ROOT = new URL('../../../', import.meta.url).pathname;
const PATTERNS: Array<[string, RegExp]> = [
  ['private key block', /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/],
  ['AWS access key id', /\bAKIA[0-9A-Z]{16}\b/],
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{30,}\b/],
  ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/],
];

describe('no secrets in the repository', () => {
  const files = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter((f) => f && !/package-lock\.json$|\.(png|ico|woff2?)$/.test(f));
  it('has files to scan', () => expect(files.length).toBeGreaterThan(50));
  for (const [name, re] of PATTERNS) {
    it(`finds no ${name}`, () => {
      const hits = files.filter((f) => { try { return re.test(readFileSync(ROOT + f, 'utf8')); } catch { return false; } }).filter((f) => f !== 'apps/api/src/secrets-scan.test.ts');
      expect(hits).toEqual([]);
    });
  }
});
