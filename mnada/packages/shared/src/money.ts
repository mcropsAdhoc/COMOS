import { type CurrencyCode, decimalsOf, isCurrencyCode } from './currency.js';

/** Money is integer minor units (bigint) plus a currency. Never floating point. */
export interface Money {
  readonly amount: bigint;
  readonly currency: CurrencyCode;
}

export type Rounding = 'down' | 'up' | 'half_even';

export class MoneyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MoneyError';
  }
}

export function money(amount: bigint, currency: CurrencyCode): Money {
  // Runtime guard: callers from untyped code (JSON, JS) must not smuggle in floats.
  if (typeof amount !== 'bigint') {
    throw new MoneyError(`amount must be a bigint of minor units, got ${typeof amount}`);
  }
  if (!isCurrencyCode(currency)) {
    throw new MoneyError(`unknown currency: ${String(currency)}`);
  }
  return Object.freeze({ amount, currency });
}

function assertSame(a: Money, b: Money): void {
  if (a.currency !== b.currency) {
    throw new MoneyError(`currency mismatch: ${a.currency} vs ${b.currency}`);
  }
}

export const add = (a: Money, b: Money): Money => (assertSame(a, b), money(a.amount + b.amount, a.currency));
export const sub = (a: Money, b: Money): Money => (assertSame(a, b), money(a.amount - b.amount, a.currency));
export const negate = (a: Money): Money => money(-a.amount, a.currency);
export const isZero = (a: Money): boolean => a.amount === 0n;

export function compare(a: Money, b: Money): -1 | 0 | 1 {
  assertSame(a, b);
  return a.amount < b.amount ? -1 : a.amount > b.amount ? 1 : 0;
}

/** Integer division with explicit rounding. For fees and rates use a ratio, never a float. */
export function mulRatio(a: Money, numerator: bigint, denominator: bigint, rounding: Rounding): Money {
  if (denominator === 0n) throw new MoneyError('zero denominator');
  let n = a.amount * numerator;
  let d = denominator;
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  const q = n / d; // truncates toward zero
  const r = n % d;
  if (r === 0n) return money(q, a.currency);
  const sign = n < 0n ? -1n : 1n;
  let result = q;
  if (rounding === 'up') {
    result = q + sign; // away from zero
  } else if (rounding === 'half_even') {
    const twice = (r < 0n ? -r : r) * 2n;
    if (twice > d || (twice === d && q % 2n !== 0n)) result = q + sign;
  }
  return money(result, a.currency);
}

/** Apply basis points (1 bp = 0.01%). 35 bps = 0.35%. */
export const mulBps = (a: Money, bps: bigint, rounding: Rounding): Money => mulRatio(a, bps, 10_000n, rounding);

/** Strict decimal parser: "1234.50" -> 123450n for KES. No exponent, no excess precision. */
export function parseDecimal(text: string, currency: CurrencyCode): Money {
  if (typeof text !== 'string') throw new MoneyError('amount text must be a string');
  const decimals = decimalsOf(currency);
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text.trim());
  if (!match) throw new MoneyError(`invalid decimal amount: ${text}`);
  const [, sign, whole, frac = ''] = match;
  if (frac.length > decimals) {
    throw new MoneyError(`${currency} allows at most ${decimals} decimal places`);
  }
  const minor = BigInt(whole! + frac.padEnd(decimals, '0'));
  return money(sign === '-' ? -minor : minor, currency);
}

export function formatDecimal(a: Money): string {
  const decimals = decimalsOf(a.currency);
  const negative = a.amount < 0n;
  const digits = (negative ? -a.amount : a.amount).toString().padStart(decimals + 1, '0');
  const whole = digits.slice(0, digits.length - decimals);
  const frac = decimals === 0 ? '' : `.${digits.slice(digits.length - decimals)}`;
  return `${negative ? '-' : ''}${whole}${frac}`;
}

/** JSON-safe form. Amounts travel as decimal strings of minor units, never numbers. */
export interface MoneyJson {
  readonly amount: string;
  readonly currency: CurrencyCode;
}
export const toJson = (a: Money): MoneyJson => ({ amount: a.amount.toString(), currency: a.currency });
export function fromJson(value: unknown): Money {
  if (typeof value !== 'object' || value === null) throw new MoneyError('money must be an object');
  const { amount, currency } = value as Record<string, unknown>;
  if (typeof amount !== 'string' || !/^-?\d+$/.test(amount)) {
    throw new MoneyError('amount must be a string of integer minor units');
  }
  if (!isCurrencyCode(currency)) throw new MoneyError(`unknown currency: ${String(currency)}`);
  return money(BigInt(amount), currency);
}
