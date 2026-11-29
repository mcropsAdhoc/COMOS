import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  add, compare, formatDecimal, fromJson, money, mulBps, mulRatio, MoneyError, parseDecimal, sub, toJson,
  CURRENCY_CODES, decimalsOf,
} from './index.js';

describe('currency table', () => {
  it('UGX and RWF have 0 decimals; KES and TZS have 2', () => {
    expect(decimalsOf('UGX')).toBe(0);
    expect(decimalsOf('RWF')).toBe(0);
    expect(decimalsOf('KES')).toBe(2);
    expect(decimalsOf('TZS')).toBe(2);
  });
});

describe('Money', () => {
  it('rejects floats and other non-bigint amounts at runtime', () => {
    // @ts-expect-error numbers are rejected by type
    // eslint-disable-next-line no-restricted-syntax -- deliberate float to prove it is rejected
    expect(() => money(10.5, 'KES')).toThrow(MoneyError);
    // @ts-expect-error numbers are rejected by type
    expect(() => money(10, 'KES')).toThrow(MoneyError);
    // @ts-expect-error unknown currency is rejected by type
    expect(() => money(10n, 'XXX')).toThrow(MoneyError);
  });

  it('refuses cross-currency arithmetic', () => {
    expect(() => add(money(1n, 'KES'), money(1n, 'UGX'))).toThrow(/mismatch/);
  });

  it('parses and formats using the currency decimals', () => {
    expect(parseDecimal('1234.50', 'KES').amount).toBe(123450n);
    expect(parseDecimal('1234', 'UGX').amount).toBe(1234n);
    expect(() => parseDecimal('1234.5', 'UGX')).toThrow(MoneyError);
    expect(() => parseDecimal('1e3', 'KES')).toThrow(MoneyError);
    expect(formatDecimal(money(5n, 'KES'))).toBe('0.05');
    expect(formatDecimal(money(-123450n, 'TZS'))).toBe('-1234.50');
    expect(formatDecimal(money(7n, 'RWF'))).toBe('7');
  });

  it('applies fees with explicit rounding (35 bps)', () => {
    const a = money(100_000n, 'UGX');
    expect(mulBps(a, 35n, 'down').amount).toBe(350n);
    expect(mulRatio(money(5n, 'UGX'), 1n, 2n, 'down').amount).toBe(2n);
    expect(mulRatio(money(5n, 'UGX'), 1n, 2n, 'up').amount).toBe(3n);
    expect(mulRatio(money(5n, 'UGX'), 1n, 2n, 'half_even').amount).toBe(2n);
    expect(mulRatio(money(7n, 'UGX'), 1n, 2n, 'half_even').amount).toBe(4n);
    expect(mulRatio(money(-5n, 'UGX'), 1n, 2n, 'up').amount).toBe(-3n);
  });

  it('round-trips JSON as strings, rejecting numbers', () => {
    const m = money(9_007_199_254_740_993n, 'TZS'); // beyond Number.MAX_SAFE_INTEGER
    expect(fromJson(toJson(m))).toEqual(m);
    expect(() => fromJson({ amount: 10, currency: 'KES' })).toThrow(MoneyError);
  });

  it('property: add/sub are inverse and compare is consistent', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: -(10n ** 18n), max: 10n ** 18n }),
        fc.bigInt({ min: -(10n ** 18n), max: 10n ** 18n }),
        fc.constantFrom(...CURRENCY_CODES),
        (x, y, c) => {
          const a = money(x, c);
          const b = money(y, c);
          expect(sub(add(a, b), b)).toEqual(a);
          expect(compare(a, b)).toBe(x < y ? -1 : x > y ? 1 : 0);
        },
      ),
    );
  });

  it('property: parse/format round-trip for every currency', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: -(10n ** 15n), max: 10n ** 15n }), fc.constantFrom(...CURRENCY_CODES), (x, c) => {
        const a = money(x, c);
        expect(parseDecimal(formatDecimal(a), c)).toEqual(a);
      }),
    );
  });

  it('property: rounded ratio is within one minor unit of exact', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10n ** 15n }),
        fc.bigInt({ min: 0n, max: 10_000n }),
        fc.constantFrom('down', 'up', 'half_even' as const),
        (x, bps, mode) => {
          const r = mulBps(money(x, 'KES'), bps, mode).amount;
          const exactFloor = (x * bps) / 10_000n;
          expect(r >= exactFloor && r <= exactFloor + 1n).toBe(true);
        },
      ),
    );
  });
});
