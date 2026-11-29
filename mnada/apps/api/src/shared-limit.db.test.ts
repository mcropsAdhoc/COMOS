import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SharedRateLimiter } from './rate-limit.js';
import { createTestDb, TEST_DB_URL } from './test-db.js';

describe.skipIf(!TEST_DB_URL)('the shared rate limit', () => {
  let pool: Awaited<ReturnType<typeof createTestDb>>['pool']; let drop: () => Promise<void>;
  beforeAll(async () => { ({ pool, drop } = await createTestDb()); });
  afterAll(async () => { await drop(); });

  it('holds across processes: two limiters on one database share one quota', async () => {
    const a = new SharedRateLimiter(pool, 3); const b = new SharedRateLimiter(pool, 3);
    const seen = [await a.take('org:1'), await b.take('org:1'), await a.take('org:1'), await b.take('org:1')];
    expect(seen.map((d) => d.allowed)).toEqual([true, true, true, false]);       // a per-process limit would have allowed 6
    expect(seen[3]).toMatchObject({ remaining: 0, limit: 3 }); expect(seen[3]!.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect((await a.take('org:2')).allowed).toBe(true);                          // another key is unaffected
  });
  it('is exact under concurrency', async () => {
    const l = new SharedRateLimiter(pool, 10);
    const results = await Promise.all(Array.from({ length: 40 }, () => l.take('burst')));
    expect(results.filter((d) => d.allowed)).toHaveLength(10);
  });
  it('falls back to a per-process limit if the database cannot be reached, instead of failing every request', async () => {
    const l = new SharedRateLimiter({ query: async () => { throw new Error('db down'); } }, 2);
    expect([await l.take('k'), await l.take('k'), await l.take('k')].map((d) => d.allowed)).toEqual([true, true, false]);
  });
});
