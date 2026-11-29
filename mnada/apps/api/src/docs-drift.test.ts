import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const ROOT = new URL('../../../', import.meta.url).pathname;
describe('the handover document matches the repository', () => {
  it('its counts of migrations, decision records and runbooks are true', () => {
    const status = readFileSync(`${ROOT}docs/STATUS.md`, 'utf8');
    const m = status.match(/(\d+) migrations, (\d+) decision records, (\d+) runbooks/); expect(m, 'STATUS.md must state its counts').not.toBeNull();
    expect(Number(m![1])).toBe(readdirSync(`${ROOT}db/migrations`).filter((f) => f.endsWith('.sql')).length);
    expect(Number(m![2])).toBe(readdirSync(`${ROOT}docs/decisions`).filter((f) => f.endsWith('.md')).length);
    expect(Number(m![3])).toBe(readdirSync(`${ROOT}docs/runbooks`).filter((f) => f.endsWith('.md')).length);
  });
  it('every runbook an alert points to exists', () => {
    const alerts = readFileSync(`${ROOT}apps/api/src/alerts.ts`, 'utf8');
    for (const m of alerts.matchAll(/docs\/runbooks\/([a-z-]+\.md)/g)) expect(() => readFileSync(`${ROOT}docs/runbooks/${m[1]}`), m[1]).not.toThrow();
  });
  it('every decision record is numbered without gaps', () => {
    const n = readdirSync(`${ROOT}docs/decisions`).filter((f) => f.endsWith('.md')).map((f) => Number(f.slice(0, 4))).sort((a, b) => a - b);
    expect(n).toEqual(n.map((_, i) => i + 1));
  });
});
