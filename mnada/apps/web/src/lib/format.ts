import { type CurrencyCode, formatDecimal, money, parseDecimal } from '@mnada/shared';

export const COUNTRIES: Record<string, string> = { UG: 'Uganda', KE: 'Kenya', RW: 'Rwanda', TZ: 'Tanzania' };
export const countryName = (c: string) => COUNTRIES[c] ?? c;

/** "996500.00" -> "996,500.00". Works on the exact decimal text derived from integer minor units; no floats anywhere. */
export function groupDigits(decimal: string): string {
  const [whole = '', frac] = decimal.split('.');
  const neg = whole.startsWith('-');
  const digits = (neg ? whole.slice(1) : whole).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}${digits}${frac !== undefined ? `.${frac}` : ''}`;
}
export function formatMoney(m: { amount: string; currency: string }): string {
  return `${m.currency} ${groupDigits(formatDecimal(money(BigInt(m.amount), m.currency as CurrencyCode)))}`;
}
/** What a person typed ("1,500.50") to integer minor units for the API. Throws a readable error. */
export function toMinorUnits(text: string, currency: string): string {
  try { return parseDecimal(text.replace(/[,\s]/g, ''), currency as CurrencyCode).amount.toString(); }
  catch { throw new Error(`Enter an amount in ${currency} with ${currency === 'UGX' || currency === 'RWF' ? 'no decimals' : 'at most 2 decimals'}.`); }
}
export const when = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }) + ' UTC' : '');

/** Plain-language status, and what happens next. */
export const STATUS: Record<string, { label: string; next: string; tone: 'info' | 'wait' | 'good' | 'bad' | 'warn' }> = {
  DRAFT: { label: 'Draft', next: 'Submit it when you are ready.', tone: 'info' },
  SUBMITTED: { label: 'Submitted', next: 'Checks are starting.', tone: 'wait' },
  SCREENING: { label: 'Being checked', next: 'We are checking the parties and preparing your quote.', tone: 'wait' },
  QUOTED: { label: 'Quote ready', next: 'A second person in your organisation needs to approve it.', tone: 'warn' },
  APPROVED: { label: 'Approved', next: 'Preparing payment instructions.', tone: 'wait' },
  AWAITING_FUNDS: { label: 'Waiting for your payment', next: 'Pay the partner shown below, using the reference.', tone: 'warn' },
  FUNDED: { label: 'Funds received', next: 'Securing the payout.', tone: 'wait' },
  RESERVED: { label: 'Payout secured', next: 'Sending the payout.', tone: 'wait' },
  PAYOUT_INSTRUCTED: { label: 'Paying the recipient', next: 'The payout partner is completing the payment.', tone: 'wait' },
  PAID: { label: 'Paid', next: 'The recipient has been paid.', tone: 'good' },
  RECONCILED: { label: 'Paid and confirmed', next: 'Confirmed against the partners’ records.', tone: 'good' },
  ON_HOLD: { label: 'On hold', next: 'This payment is being reviewed. We will update it.', tone: 'bad' },
  REJECTED: { label: 'Rejected', next: 'This payment will not go ahead.', tone: 'bad' },
  EXPIRED: { label: 'Quote expired', next: 'Ask for a new quote. It will need approving again.', tone: 'warn' },
  PAYOUT_UNKNOWN: { label: 'Confirming payout', next: 'We are confirming the result with the partner.', tone: 'wait' },
  PAYOUT_FAILED: { label: 'Payout failed', next: 'Your money will be returned.', tone: 'bad' },
  REFUND_PENDING: { label: 'Refund in progress', next: 'Your money is being returned.', tone: 'wait' },
  REFUNDED: { label: 'Refunded', next: 'Your money has been returned.', tone: 'info' },
};
export const IN_PROGRESS = ['SUBMITTED', 'SCREENING', 'APPROVED', 'FUNDED', 'RESERVED', 'PAYOUT_INSTRUCTED', 'PAYOUT_UNKNOWN', 'PAYOUT_FAILED', 'REFUND_PENDING'];

/** 35 -> "0.35". Basis points to a percent with integer arithmetic only. */
export const bpsPercent = (bps: number): string => `${(bps - (bps % 100)) / 100}.${String(bps % 100).padStart(2, '0')}`;
