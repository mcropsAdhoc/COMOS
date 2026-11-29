import fc from 'fast-check';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CurrencyCode } from '@mnada/shared';
import { verifyAuditChain } from './audit.js';
import { withTransaction } from './db.js';
import {
  balanceMismatches, consumeReservation, createAccount, createPool, getBalance, InsufficientLiquidityError,
  JournalKeyConflictError, poolAvailableAmount, poolBelowMinimum, postJournal, releaseExpired, releaseReservation,
  reserve, reverseJournal, unbalancedJournals,
} from './ledger.js';
import { createTestDb, TEST_DB_URL } from './test-db.js';

let n = 0;
const uid = (p: string) => `${p}-${++n}-${Math.random().toString(36).slice(2, 8)}`;

describe.skipIf(!TEST_DB_URL)('ledger (database)', () => {
  let pool: pg.Pool; let drop: () => Promise<void>;
  beforeAll(async () => { ({ pool, drop } = await createTestDb()); });
  afterAll(async () => { await drop(); });

  // Ledger writes must run in a transaction: the balance checks are deferred to commit.
  const pj = (i: Parameters<typeof postJournal>[1]) => withTransaction(pool, (tx) => postJournal(tx, i));
  const rs = (...a: Parameters<typeof reserve> extends [unknown, ...infer R] ? R : never) => withTransaction(pool, (tx) => reserve(tx, ...a));
  const rel = (...a: Parameters<typeof releaseReservation> extends [unknown, ...infer R] ? R : never) => withTransaction(pool, (tx) => releaseReservation(tx, ...a));
  const rev = (...a: Parameters<typeof reverseJournal> extends [unknown, ...infer R] ? R : never) => withTransaction(pool, (tx) => reverseJournal(tx, ...a));
  const acct = (c: CurrencyCode, kind: 'payable' | 'fx_position' = 'payable') => createAccount(pool, uid('acct'), c, kind);
  const draftPayment = async () =>
    (await pool.query<{ id: string }>("INSERT INTO payment (organisation_ref, amount, currency, idempotency_key) VALUES ('org', 1, 'UGX', $1) RETURNING id", [uid('k')])).rows[0]!.id;
  const fund = async (accountId: string, other: string, amount: bigint, c: CurrencyCode) =>
    pj({ idempotencyKey: uid('fund'), description: 'fund', entries: [{ accountId, currency: c, amount }, { accountId: other, currency: c, amount: -amount }] });

  describe('database backstops (R6, invariants 1 and 3)', () => {
    const rawTx = async (fn: (c: pg.PoolClient) => Promise<void>) => {
      const c = await pool.connect();
      try { await c.query('BEGIN'); await fn(c); await c.query('COMMIT'); } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
    };

    it('rejects an unbalanced journal at commit', async () => {
      const a = await acct('UGX'), b = await acct('UGX');
      await expect(rawTx(async (c) => {
        const j = (await c.query('INSERT INTO journal (idempotency_key, description) VALUES ($1,$2) RETURNING id', [uid('j'), 'x'])).rows[0].id;
        await c.query("INSERT INTO entry (journal_id, account_id, currency, amount) VALUES ($1,$2,'UGX',100)", [j, a]);
        await c.query("INSERT INTO entry (journal_id, account_id, currency, amount) VALUES ($1,$2,'UGX',-90)", [j, b]);
      })).rejects.toThrow(/unbalanced/);
    });
    it('rejects a journal that balances only across currencies, and one with fewer than two entries', async () => {
      const a = await acct('UGX'), b = await acct('KES');
      await expect(rawTx(async (c) => {
        const j = (await c.query('INSERT INTO journal (idempotency_key, description) VALUES ($1,$2) RETURNING id', [uid('j'), 'x'])).rows[0].id;
        await c.query("INSERT INTO entry (journal_id, account_id, currency, amount) VALUES ($1,$2,'UGX',100)", [j, a]);
        await c.query("INSERT INTO entry (journal_id, account_id, currency, amount) VALUES ($1,$2,'KES',-100)", [j, b]);
      })).rejects.toThrow(/unbalanced/);
      await expect(rawTx(async (c) => { await c.query('INSERT INTO journal (idempotency_key, description) VALUES ($1,$2)', [uid('j'), 'empty']); })).rejects.toThrow(/at least two/);
    });
    it('rejects an entry whose currency differs from its account', async () => {
      const a = await acct('UGX'), b = await acct('UGX');
      await expect(rawTx(async (c) => {
        const j = (await c.query('INSERT INTO journal (idempotency_key, description) VALUES ($1,$2) RETURNING id', [uid('j'), 'x'])).rows[0].id;
        await c.query("INSERT INTO entry (journal_id, account_id, currency, amount) VALUES ($1,$2,'KES',100)", [j, a]);
        await c.query("INSERT INTO entry (journal_id, account_id, currency, amount) VALUES ($1,$2,'KES',-100)", [j, b]);
      })).rejects.toThrow(/foreign key/);
    });
    it('journals and entries are append-only', async () => {
      const a = await acct('UGX'), b = await acct('UGX');
      const { id } = await fund(a, b, 10n, 'UGX');
      await expect(pool.query('UPDATE entry SET amount = 5 WHERE journal_id = $1', [id])).rejects.toThrow(/append-only/);
      await expect(pool.query('DELETE FROM entry WHERE journal_id = $1', [id])).rejects.toThrow(/append-only/);
      await expect(pool.query("UPDATE journal SET description='x' WHERE id = $1", [id])).rejects.toThrow(/append-only/);
      await expect(pool.query('TRUNCATE entry CASCADE')).rejects.toThrow();
    });
    it('a withdrawal that would eat into reserved liquidity is refused', async () => {
      const p = await createPool(pool, uid('partner'), 'UGX'); const src = await acct('UGX'); const dst = await acct('UGX');
      await fund(p.ledgerAccountId, src, 100n, 'UGX');
      await rs(p.id, await draftPayment(), 80n, new Date(Date.now() + 60_000));
      await expect(pj({ idempotencyKey: uid('w'), description: 'w', entries: [{ accountId: p.ledgerAccountId, currency: 'UGX', amount: -30n }, { accountId: dst, currency: 'UGX', amount: 30n }] })).rejects.toThrow(/overdrawn/);
      expect(await poolAvailableAmount(pool, p.id)).toBe(20n);
    });
  });

  describe('service behaviour', () => {
    it('posts a cross-currency payment as two balanced sets joined by FX position accounts', async () => {
      const buyer = await acct('UGX'), fxU = await acct('UGX', 'fx_position'), fxK = await acct('KES', 'fx_position'), supplier = await acct('KES');
      const j = await pj({ idempotencyKey: uid('fx'), description: 'fx', entries: [
        { accountId: buyer, currency: 'UGX', amount: -1000n }, { accountId: fxU, currency: 'UGX', amount: 1000n },
        { accountId: fxK, currency: 'KES', amount: -3000n }, { accountId: supplier, currency: 'KES', amount: 3000n }] });
      expect(j.replayed).toBe(false);
      expect((await getBalance(pool, supplier)).amount).toBe(3000n);
      expect((await getBalance(pool, fxK)).amount).toBe(-3000n);
    });
    it('replaying a journal key creates nothing; changing entries under the same key is refused', async () => {
      const a = await acct('UGX'), b = await acct('UGX'); const key = uid('rep');
      const entries = [{ accountId: a, currency: 'UGX' as const, amount: 7n }, { accountId: b, currency: 'UGX' as const, amount: -7n }];
      const first = await pj({ idempotencyKey: key, description: 'x', entries });
      const again = await pj({ idempotencyKey: key, description: 'x', entries });
      expect(again).toEqual({ id: first.id, replayed: true });
      expect((await getBalance(pool, a)).amount).toBe(7n);
      await expect(pj({ idempotencyKey: key, description: 'x', entries: [{ ...entries[0]!, amount: 8n }, { ...entries[1]!, amount: -8n }] })).rejects.toBeInstanceOf(JournalKeyConflictError);
    });
    it('corrections are reversal journals, once only', async () => {
      const a = await acct('UGX'), b = await acct('UGX');
      const j = await fund(a, b, 50n, 'UGX');
      const r = await rev(j.id, uid('rev'));
      expect((await getBalance(pool, a)).amount).toBe(0n);
      expect(r.replayed).toBe(false);
      await expect(rev(j.id, uid('rev2'))).rejects.toThrow(/already reversed/);
    });
    it('reserve is idempotent, refuses overselling, and release restores availability', async () => {
      const p = await createPool(pool, uid('partner'), 'KES'); const src = await acct('KES');
      await fund(p.ledgerAccountId, src, 100n, 'KES');
      const pay = await draftPayment(); const exp = new Date(Date.now() + 60_000);
      const r1 = await rs(p.id, pay, 60n, exp);
      expect((await rs(p.id, pay, 60n, exp)).replayed).toBe(true);
      await expect(rs(p.id, await draftPayment(), 41n, exp)).rejects.toBeInstanceOf(InsufficientLiquidityError);
      await rel(r1.id, 'test'); await rel(r1.id, 'test');
      expect(await poolAvailableAmount(pool, p.id)).toBe(100n);
    });
    it('expired reservations are released by the sweeper', async () => {
      const p = await createPool(pool, uid('partner'), 'UGX'); const src = await acct('UGX');
      await fund(p.ledgerAccountId, src, 100n, 'UGX');
      await rs(p.id, await draftPayment(), 40n, new Date(Date.now() - 1000));
      await rs(p.id, await draftPayment(), 10n, new Date(Date.now() + 60_000));
      expect(await withTransaction(pool, (tx) => releaseExpired(tx, new Date()))).toBe(1);
      expect(await poolAvailableAmount(pool, p.id)).toBe(90n);
    });
    it('consuming a reservation pays out and frees the hold atomically; a second consume replays', async () => {
      const p = await createPool(pool, uid('partner'), 'UGX'); const src = await acct('UGX'); const dest = await acct('UGX');
      await fund(p.ledgerAccountId, src, 100n, 'UGX');
      const pay = await draftPayment();
      const r = await rs(p.id, pay, 70n, new Date(Date.now() + 60_000));
      const payout = { idempotencyKey: uid('payout'), description: 'payout', paymentId: pay, entries: [
        { accountId: p.ledgerAccountId, currency: 'UGX' as const, amount: -70n }, { accountId: dest, currency: 'UGX' as const, amount: 70n }] };
      await withTransaction(pool, (tx) => consumeReservation(tx, r.id, payout));
      const again = await withTransaction(pool, (tx) => consumeReservation(tx, r.id, payout));
      expect(again.replayed).toBe(true);
      expect(await poolAvailableAmount(pool, p.id)).toBe(30n);
      await expect(rel(r.id, 'late')).rejects.toThrow(/consumed/);
    });
    it('flags a pool below its minimum level', async () => {
      const p = await createPool(pool, uid('partner'), 'UGX', 50n); const src = await acct('UGX');
      await fund(p.ledgerAccountId, src, 60n, 'UGX');
      expect(await withTransaction(pool, (tx) => poolBelowMinimum(tx, p.id))).toBe(false);
      await rs(p.id, await draftPayment(), 20n, new Date(Date.now() + 60_000));
      expect(await withTransaction(pool, (tx) => poolBelowMinimum(tx, p.id))).toBe(true);
    });
    it('concurrent reservations never oversell a pool', async () => {
      const p = await createPool(pool, uid('partner'), 'UGX'); const src = await acct('UGX');
      await fund(p.ledgerAccountId, src, 100n, 'UGX');
      const pays = await Promise.all(Array.from({ length: 10 }, draftPayment));
      const results = await Promise.allSettled(pays.map((pay) => withTransaction(pool, (tx) => reserve(tx, p.id, pay, 30n, new Date(Date.now() + 60_000)))));
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
      for (const r of results) if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(InsufficientLiquidityError);
      expect(await poolAvailableAmount(pool, p.id)).toBe(10n);
    });
  });

  describe('property: invariants hold over random operation sequences', () => {
    type Op =
      | { t: 'xfer'; c: 'UGX' | 'KES'; from: number; to: number; amt: bigint }
      | { t: 'fx'; x: bigint; y: bigint }
      | { t: 'reserve'; pool: 0 | 1; amt: bigint }
      | { t: 'release' | 'consume' | 'reverse'; i: number };
    const amt = fc.bigInt({ min: 1n, max: 2_000_000n });
    const op: fc.Arbitrary<Op> = fc.oneof(
      fc.record({ t: fc.constant('xfer' as const), c: fc.constantFrom('UGX' as const, 'KES' as const), from: fc.nat(3), to: fc.nat(3), amt }),
      fc.record({ t: fc.constant('fx' as const), x: amt, y: amt }),
      fc.record({ t: fc.constant('reserve' as const), pool: fc.constantFrom(0 as const, 1 as const), amt }),
      fc.record({ t: fc.constantFrom('release' as const, 'consume' as const, 'reverse' as const), i: fc.nat(30) }),
    );
    const EXPECTED = /overdrawn|insufficient liquidity|already reversed|cannot be|is consumed|already/;

    it('keeps every journal balanced, balances rebuildable, and pools non-negative', async () => {
      await fc.assert(fc.asyncProperty(fc.array(op, { maxLength: 22 }), async (ops) => {
        const accts = {
          UGX: [await acct('UGX'), await acct('UGX'), await acct('UGX', 'fx_position')],
          KES: [await acct('KES'), await acct('KES'), await acct('KES', 'fx_position')],
        };
        const pools = [await createPool(pool, uid('pU'), 'UGX'), await createPool(pool, uid('pK'), 'KES')];
        await fund(pools[0]!.ledgerAccountId, accts.UGX[0]!, 3_000_000n, 'UGX');
        await fund(pools[1]!.ledgerAccountId, accts.KES[0]!, 3_000_000n, 'KES');
        const list = (c: 'UGX' | 'KES') => [...accts[c], pools[c === 'UGX' ? 0 : 1]!.ledgerAccountId];
        const journals: string[] = [];
        const reservations: Array<{ id: string; pay: string; pool: number; amt: bigint }> = [];

        for (const o of ops) {
          try {
            await withTransaction(pool, async (tx) => {
              if (o.t === 'xfer') {
                if (o.from === o.to) return;
                const l = list(o.c);
                journals.push((await postJournal(tx, { idempotencyKey: uid('x'), description: 'x', entries: [
                  { accountId: l[o.from]!, currency: o.c, amount: -o.amt }, { accountId: l[o.to]!, currency: o.c, amount: o.amt }] })).id);
              } else if (o.t === 'fx') {
                journals.push((await postJournal(tx, { idempotencyKey: uid('fx'), description: 'fx', entries: [
                  { accountId: accts.UGX[1]!, currency: 'UGX', amount: -o.x }, { accountId: accts.UGX[2]!, currency: 'UGX', amount: o.x },
                  { accountId: accts.KES[2]!, currency: 'KES', amount: -o.y }, { accountId: accts.KES[1]!, currency: 'KES', amount: o.y }] })).id);
              } else if (o.t === 'reserve') {
                const pay = (await tx.query<{ id: string }>("INSERT INTO payment (organisation_ref, amount, currency, idempotency_key) VALUES ('o', 1, 'UGX', $1) RETURNING id", [uid('k')])).rows[0]!.id;
                const r = await reserve(tx, pools[o.pool]!.id, pay, o.amt, new Date(Date.now() + 60_000));
                reservations.push({ id: r.id, pay, pool: o.pool, amt: o.amt });
              } else if (o.t === 'reverse') {
                if (journals.length) await reverseJournal(tx, journals[o.i % journals.length]!, uid('rev'));
              } else if (reservations.length) {
                const r = reservations[o.i % reservations.length]!;
                if (o.t === 'release') await releaseReservation(tx, r.id, 'prop');
                else {
                  const c = r.pool === 0 ? 'UGX' : 'KES';
                  await consumeReservation(tx, r.id, { idempotencyKey: `consume:${r.id}`, description: 'payout', paymentId: r.pay, entries: [
                    { accountId: pools[r.pool]!.ledgerAccountId, currency: c, amount: -r.amt }, { accountId: accts[c][1]!, currency: c, amount: r.amt }] });
                }
              }
            });
          } catch (e) {
            if (!(e instanceof Error) || !EXPECTED.test(e.message)) throw e; // anything else is a real bug
          }
        }

        expect(await unbalancedJournals(pool)).toEqual([]);
        expect(await balanceMismatches(pool)).toEqual([]);
        for (const p of pools) expect(await poolAvailableAmount(pool, p.id)).toBeGreaterThanOrEqual(0n);
        expect(await verifyAuditChain(pool)).toBeNull();
      }), { numRuns: 25 });
    }, 120_000);
  });
});
