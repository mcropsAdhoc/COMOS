import { type CurrencyCode, isCurrencyCode } from '@mnada/shared';

/** Signed minor units: positive = debit, negative = credit. */
export interface LedgerEntry {
  readonly accountId: string;
  readonly currency: CurrencyCode;
  readonly amount: bigint;
}

export class LedgerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LedgerError';
  }
}

/** Invariant 1, checked in code before the database checks it again at commit. */
export function validateJournal(entries: readonly LedgerEntry[]): void {
  if (entries.length < 2) throw new LedgerError('a journal needs at least two entries');
  const sums = new Map<CurrencyCode, bigint>();
  for (const e of entries) {
    if (typeof e.amount !== 'bigint') throw new LedgerError('entry amounts must be bigint minor units');
    if (e.amount === 0n) throw new LedgerError('zero-value entries are not allowed');
    if (!isCurrencyCode(e.currency)) throw new LedgerError(`unknown currency ${String(e.currency)}`);
    sums.set(e.currency, (sums.get(e.currency) ?? 0n) + e.amount);
  }
  for (const [currency, sum] of sums) {
    if (sum !== 0n) throw new LedgerError(`journal is unbalanced in ${currency} by ${sum}`);
  }
}

/** Negated entries: a correction is a new journal, never an edit (R6). */
export const reverseEntries = (entries: readonly LedgerEntry[]): LedgerEntry[] =>
  entries.map((e) => ({ ...e, amount: -e.amount }));

/** Invariant 4 helper: balances rebuilt from entries alone. */
export function rebuildBalances(entries: Iterable<Pick<LedgerEntry, 'accountId' | 'amount'>>): Map<string, bigint> {
  const out = new Map<string, bigint>();
  for (const e of entries) out.set(e.accountId, (out.get(e.accountId) ?? 0n) + e.amount);
  return out;
}

/** Invariant 3: available = confirmed balance - active reservations. */
export const poolAvailable = (confirmed: bigint, activeReservations: bigint): bigint => confirmed - activeReservations;
