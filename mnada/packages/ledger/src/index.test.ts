import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { LedgerError, rebuildBalances, reverseEntries, validateJournal, type LedgerEntry } from './index.js';

const e = (accountId: string, currency: 'UGX' | 'KES', amount: bigint): LedgerEntry => ({ accountId, currency, amount });

describe('validateJournal', () => {
  it('accepts a balanced single-currency journal', () => {
    expect(() => validateJournal([e('a', 'UGX', 100n), e('b', 'UGX', -100n)])).not.toThrow();
  });
  it('accepts a cross-currency payment as two balanced sets joined by FX position accounts', () => {
    expect(() => validateJournal([
      e('buyer', 'UGX', -1000n), e('fx_ugx', 'UGX', 1000n),
      e('fx_kes', 'KES', -3000n), e('supplier', 'KES', 3000n),
    ])).not.toThrow();
  });
  it('rejects a journal that balances only across currencies', () => {
    expect(() => validateJournal([e('a', 'UGX', 100n), e('b', 'KES', -100n)])).toThrow(LedgerError);
  });
  it('rejects single-entry, zero and unbalanced journals', () => {
    expect(() => validateJournal([e('a', 'UGX', 0n)])).toThrow(/two entries/);
    expect(() => validateJournal([e('a', 'UGX', 0n), e('b', 'UGX', 0n)])).toThrow(/zero/);
    expect(() => validateJournal([e('a', 'UGX', 5n), e('b', 'UGX', -4n)])).toThrow(/unbalanced/);
  });
  it('property: a journal built from random splits always balances, and so does its reversal', () => {
    fc.assert(fc.property(
      fc.array(fc.bigInt({ min: 1n, max: 10n ** 12n }), { minLength: 1, maxLength: 8 }),
      (parts) => {
        const total = parts.reduce((a, b) => a + b, 0n);
        const entries = [e('src', 'UGX', -total), ...parts.map((p, i) => e(`dst${i}`, 'UGX', p))];
        validateJournal(entries);
        validateJournal(reverseEntries(entries));
        const net = rebuildBalances([...entries, ...reverseEntries(entries)]);
        for (const v of net.values()) expect(v).toBe(0n);
      },
    ));
  });
});
