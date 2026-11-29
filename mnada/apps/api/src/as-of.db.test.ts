import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { balancesAsOf } from './ledger.js';
import { TEST_DB_URL } from './test-db.js';
import { createFlowHarness } from './test-flows.js';

describe.skipIf(!TEST_DB_URL)('the books as of a past moment', () => {
  let h: Awaited<ReturnType<typeof createFlowHarness>>; let db: pg.Pool;
  beforeAll(async () => { h = await createFlowHarness(); db = h.db; });
  afterAll(async () => { h.restoreRates(); await h.drop(); });
  const live = async () => new Map((await db.query<{ code: string; balance: string }>('SELECT a.code, b.balance::text FROM ledger_balance b JOIN ledger_account a ON a.id = b.account_id')).rows.map((r) => [r.code, BigInt(r.balance)]));
  const asOf = async (at: Date) => new Map((await balancesAsOf(db, at)).map((r) => [r.code, r.balance]));
  const dbNow = async () => (await db.query<{ t: Date }>("SELECT clock_timestamp() AS t")).rows[0]!.t;
  const pause = () => new Promise((r) => setTimeout(r, 30));

  it('reproduces exactly what the balances were at an earlier moment, and equals the live balances now', async () => {
    await h.pay('ugke', 10_000_000n); await pause();
    const t1 = await dbNow(); const snap1 = await live(); await pause();
    await h.pay('keug', 45_000_000n); await h.net(); await h.settleAll(); await pause();
    const t2 = await dbNow(); const snap2 = await live();
    expect(snap1).not.toEqual(snap2);                                           // the books really did move
    const a1 = await asOf(t1); const a2 = await asOf(t2);
    for (const [code, bal] of snap1) expect(a1.get(code) ?? 0n, `${code} at t1`).toBe(bal);
    for (const [code, bal] of snap2) expect(a2.get(code) ?? 0n, `${code} at t2`).toBe(bal);
    expect(await asOf(new Date(Date.now() + 1000))).toEqual(await live());      // "as of now" is the live books
    await h.healthy();
  });
  it('as of before anything happened, every balance is zero and nothing is listed that did not exist yet', async () => {
    const before = await asOf(new Date('2000-01-01T00:00:00Z'));
    expect([...before.values()].every((v) => v === 0n)).toBe(true); expect(before.size).toBe(0);
  });
  it('every as-of view balances to zero in each currency (the books always did)', async () => {
    const rows = await balancesAsOf(db, new Date(Date.now() + 1000)); const byCcy = new Map<string, bigint>();
    for (const r of rows) byCcy.set(r.currency, (byCcy.get(r.currency) ?? 0n) + r.balance);
    for (const [ccy, sum] of byCcy) expect(sum, ccy).toBe(0n);
  });
});
