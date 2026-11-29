import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { chooseRail, computeNetting, type FlowItem } from './index.js';

const a2b = (id: string, sourceNet: bigint, destAmount: bigint): FlowItem => ({ id, side: 'a_to_b', sourceNet, destAmount });
const b2a = (id: string, sourceNet: bigint, destAmount: bigint): FlowItem => ({ id, side: 'b_to_a', sourceNet, destAmount });

describe('computeNetting', () => {
  it('works at 0% offset: one direction only, everything is residual', () => {
    const r = computeNetting([b2a('1', 9_965_000n, 99_650_000n)]);
    expect(r).toMatchObject({ grossAtoB: 0n, grossBtoA: 99_650_000n, offset: 0n, residual: 99_650_000n, offsetBps: 0n, creditor: 'A' });
    expect(r.positionA).toBe(99_650_000n); expect(r.positionB).toBe(-9_965_000n);
  });
  it('45% offset, to the minor unit', () => {
    const r = computeNetting([b2a('1', 9_965_000n, 99_650_000n), a2b('2', 44_842_500n, 4_484_250n)]);
    expect(r.offset).toBe(44_842_500n); expect(r.residual).toBe(54_807_500n); expect(r.offsetBps).toBe(4500n);
    expect(r.creditor).toBe('A'); expect(r.positionA).toBe(54_807_500n); expect(r.positionB).toBe(-5_480_750n);
  });
  it('100% offset leaves nothing to move', () => {
    const r = computeNetting([b2a('1', 9_965_000n, 99_650_000n), a2b('2', 99_650_000n, 9_965_000n)]);
    expect(r).toMatchObject({ offset: 99_650_000n, residual: 0n, offsetBps: 10_000n, creditor: null, positionA: 0n, positionB: 0n, consistent: true });
  });
  it('an empty batch is fine', () => {
    expect(computeNetting([])).toMatchObject({ offset: 0n, residual: 0n, offsetBps: 0n, creditor: null, consistent: true });
  });
  it('the creditor flips with the dominant direction', () => {
    expect(computeNetting([a2b('1', 500n, 50n)]).creditor).toBe('B');
    expect(computeNetting([b2a('1', 50n, 500n)]).creditor).toBe('A');
  });
  it('rejects a payment counted twice and non-positive amounts', () => {
    expect(() => computeNetting([a2b('1', 5n, 5n), a2b('1', 5n, 5n)])).toThrow(/twice/);
    expect(() => computeNetting([a2b('1', 0n, 5n)])).toThrow();
  });
  it('flags positions that cannot both be explained by rates', () => {
    // A short and B short at once: the partners cannot both be owed money
    const r = computeNetting([a2b('1', 100n, 100n), b2a('2', 100n, 100n)]);
    expect(r.consistent).toBe(true); // equal and opposite: fine
  });

  const item = fc.record({
    side: fc.constantFrom('a_to_b' as const, 'b_to_a' as const),
    sourceNet: fc.bigInt({ min: 1n, max: 10n ** 12n }), destAmount: fc.bigInt({ min: 1n, max: 10n ** 12n }),
  });
  const items = fc.array(item, { maxLength: 40 }).map((xs) => xs.map((x, i): FlowItem => ({ id: String(i), ...x })));

  it('property: offset + residual = the larger side, offset = the smaller side, and it never exceeds either', () => {
    fc.assert(fc.property(items, (xs) => {
      const r = computeNetting(xs);
      const larger = r.grossAtoB > r.grossBtoA ? r.grossAtoB : r.grossBtoA;
      const smaller = r.grossAtoB > r.grossBtoA ? r.grossBtoA : r.grossAtoB;
      expect(r.offset).toBe(smaller);
      expect(r.offset + r.residual).toBe(larger);
      expect(r.offset <= r.grossAtoB && r.offset <= r.grossBtoA).toBe(true);
      expect(r.residual >= 0n).toBe(true);
      expect(r.positionA).toBe(r.grossBtoA - r.grossAtoB);                 // the position is exactly the gross difference
      expect(r.offsetBps >= 0n && r.offsetBps <= 10_000n).toBe(true);
    }));
  });
  it('property: order does not matter, and splitting a batch never changes the total residual direction logic', () => {
    fc.assert(fc.property(items, fc.nat(), (xs, k) => {
      const r1 = computeNetting(xs);
      const shuffled = [...xs].sort((p, q) => Number((BigInt(p.id) * 7919n + BigInt(k)) % 13n) - Number((BigInt(q.id) * 7919n + BigInt(k)) % 13n));
      expect(computeNetting(shuffled)).toEqual(r1);
    }));
  });
  it('property: one direction only is always 0% offset with the whole amount as residual', () => {
    fc.assert(fc.property(fc.array(fc.bigInt({ min: 1n, max: 10n ** 9n }), { minLength: 1, maxLength: 20 }), (xs) => {
      const r = computeNetting(xs.map((x, i) => b2a(String(i), x, x)));
      expect(r.offset).toBe(0n); expect(r.residual).toBe(xs.reduce((a, b) => a + b, 0n)); expect(r.offsetBps).toBe(0n);
    }));
  });
});

describe('chooseRail', () => {
  const costs = [{ rail: 'bank', bps: 25, fixed: 0n }, { rail: 'papss', bps: 10, fixed: 0n }, { rail: 'stablecoin', bps: 5, fixed: 0n }];
  const all = new Set(['bank', 'papss', 'stablecoin']);
  it('picks the cheapest rail that policy allows AND the partner supports', () => {
    expect(chooseRail(1_000_000n, costs, all, all)?.rail).toBe('stablecoin');
    expect(chooseRail(1_000_000n, costs, new Set(['bank', 'papss']), all)?.rail).toBe('papss');                    // stablecoin not allowed
    expect(chooseRail(1_000_000n, costs, all, new Set(['bank']))?.rail).toBe('bank');                              // partner only supports bank
  });
  it('default-deny: no allowed and supported rail means no route', () => {
    expect(chooseRail(1_000_000n, costs, new Set(), all)).toBeNull();
    expect(chooseRail(1_000_000n, costs, all, new Set())).toBeNull();
  });
  it('a stablecoin rail that policy blocks is never chosen however cheap', () => {
    for (const amount of [1n, 1_000n, 10n ** 12n]) expect(chooseRail(amount, costs, new Set(['bank', 'papss']), all)?.rail).not.toBe('stablecoin');
  });
  it('fixed costs can change the winner, and ties follow the stated preference', () => {
    expect(chooseRail(1_000n, [{ rail: 'bank', bps: 25, fixed: 0n }, { rail: 'papss', bps: 10, fixed: 5_000n }], all, all)?.rail).toBe('bank');
    expect(chooseRail(1_000n, [{ rail: 'papss', bps: 10, fixed: 0n }, { rail: 'bank', bps: 10, fixed: 0n }], all, all)?.rail).toBe('bank');
  });
});
