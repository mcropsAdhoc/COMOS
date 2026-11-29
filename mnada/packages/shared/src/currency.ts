/**
 * Currency table. Minor-unit decimals come from here and nowhere else.
 * UGX and RWF have 0 decimals; KES and TZS have 2 (ISO 4217).
 */
export const CURRENCIES = {
  UGX: { decimals: 0, name: 'Ugandan shilling' },
  RWF: { decimals: 0, name: 'Rwandan franc' },
  KES: { decimals: 2, name: 'Kenyan shilling' },
  TZS: { decimals: 2, name: 'Tanzanian shilling' },
  USD: { decimals: 2, name: 'US dollar' },
  EUR: { decimals: 2, name: 'Euro' },
} as const;

export type CurrencyCode = keyof typeof CURRENCIES;

export const CURRENCY_CODES = Object.keys(CURRENCIES) as CurrencyCode[];

export function isCurrencyCode(value: unknown): value is CurrencyCode {
  return typeof value === 'string' && Object.hasOwn(CURRENCIES, value);
}

export function decimalsOf(currency: CurrencyCode): number {
  return CURRENCIES[currency].decimals;
}
