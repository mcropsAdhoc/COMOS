export interface ExplainInput {
  state: string; heldFrom: string | null; amount: string; currency: string; destAmount?: string; destCurrency?: string; feeText?: string;
  createdAt: Date; lastChangeAt: Date; now: Date; payoutUnknown?: boolean; queuedForLiquidity?: boolean;
  /** Who is looking: a customer sees plain words only, never a compliance reason. */
  audience: 'customer' | 'staff';
}
export interface Explanation { headline: string; whatHappened: string[]; whatHappensNext: string; whoActs: 'you' | 'your approver' | 'Mnada' | 'the partner' | 'nobody' | 'a reviewer'; typicalWait: string; needsYourAction: boolean; version: string }
export const EXPLAINER_VERSION = 'templates/1';

const MIN = 60_000;
const waited = (a: Date, b: Date) => { const m = Math.max(0, Math.round((b.getTime() - a.getTime()) / MIN)); return m < 2 ? 'a moment' : m < 120 ? `${m} minutes` : `${Math.round(m / 60)} hours`; };

/**
 * Says, in plain words, where a payment is, why, who has to act, and about how long that usually takes. Deterministic: the same facts always give the same
 * words, so it can be tested and audited. A language model may later REPHRASE it through an adapter (see model.ts), never decide anything.
 * Customers never see the reason for a compliance hold.
 */
export function explainPayment(i: ExplainInput): Explanation {
  const amt = `${i.amount} ${i.currency}`; const dest = i.destAmount && i.destCurrency ? `${i.destAmount} ${i.destCurrency}` : 'the quoted amount';
  const since = waited(i.lastChangeAt, i.now); const done: string[] = [];
  const order = ['SUBMITTED', 'SCREENING', 'QUOTED', 'APPROVED', 'AWAITING_FUNDS', 'FUNDED', 'RESERVED', 'PAYOUT_INSTRUCTED', 'PAID'];
  const idx = order.indexOf(i.state === 'ON_HOLD' && i.heldFrom ? i.heldFrom : i.state);
  if (idx >= 1) done.push('Your payment was submitted and the business checks ran.');
  if (idx >= 3) done.push(`A second person approved it, with the fee and rate locked: ${i.feeText ?? 'fee shown in the quote'}.`);
  if (idx >= 5) done.push('Your money arrived at the partner.');
  if (idx >= 7) done.push('The destination partner was told to pay.');
  const e = (headline: string, next: string, who: Explanation['whoActs'], wait: string, you = false): Explanation => ({ headline, whatHappened: done, whatHappensNext: next, whoActs: who, typicalWait: wait, needsYourAction: you, version: EXPLAINER_VERSION });
  switch (i.state) {
    case 'DRAFT': return e('This payment is a draft.', 'Review it and submit it when it is ready. Nothing has been checked or sent.', 'you', 'Waiting for you', true);
    case 'SUBMITTED': case 'SCREENING': return e('We are checking your payment.', 'Checks on the business and the recipient run automatically, then a quote is prepared.', 'Mnada', 'usually under a minute');
    case 'QUOTED': return e(`Your quote is ready: ${dest} will reach the recipient.`, 'A different person at your business must approve it. The rate is locked until the quote expires.', 'your approver', 'as soon as they approve', i.audience === 'customer');
    case 'APPROVED': return e('Approved. Preparing payment instructions.', 'You will be shown where to pay and which reference to use.', 'Mnada', 'a few seconds');
    case 'AWAITING_FUNDS': return e(`Waiting for your ${amt}.`, 'Pay the amount to the partner with the reference shown. The payment moves as soon as the partner reports it.', 'you', 'usually minutes after you pay', true);
    case 'FUNDED': case 'RESERVED': return e('Your money arrived. Securing funds for the recipient.', 'The destination partner reserves the money, then is told to pay.', 'Mnada', 'usually minutes');
    case 'PAYOUT_INSTRUCTED': return e(`The destination partner is paying ${dest}.`, 'Partners usually confirm quickly. If the partner is slow to answer we ask it directly and never send the instruction twice.', 'the partner', i.payoutUnknown ? 'we are asking the partner now' : 'usually minutes');
    case 'PAYOUT_UNKNOWN': return e('We are confirming the payout with the partner.', 'The partner did not answer in time. This does not mean it failed: we ask it by reference and will not send the payment again. If it did not pay, you are refunded once.', 'Mnada', `we have been confirming for ${since}`);
    case 'PAID': return e(`Paid. ${dest} reached the recipient.`, 'Nothing more to do. A receipt is in your statement.', 'nobody', 'done');
    case 'ON_HOLD': return e(i.audience === 'customer' ? 'Your payment is being reviewed.' : `On hold (from ${i.heldFrom ?? 'an earlier step'}): a reviewer decides.`, i.audience === 'customer' ? 'A person is reviewing it. We will tell you the result; you do not need to do anything unless we contact you.' : 'Release or reject it with a written reason.', 'a reviewer', `waiting ${since}`);
    case 'REFUND_PENDING': return e('We are refunding your payment.', 'The money is being returned to the account it came from, once.', 'Mnada', 'usually the same day');
    case 'REFUNDED': return e('Refunded.', 'The money was returned to you. A new payment can be started at any time.', 'nobody', 'done');
    case 'REJECTED': case 'EXPIRED': return e(i.state === 'EXPIRED' ? 'This quote expired before it was approved.' : 'This payment was not accepted.', 'Start a new payment to get a fresh quote.', 'you', 'done', i.state === 'EXPIRED');
    default: return e('Your payment is in progress.', 'We will update this page as it moves.', 'Mnada', since);
  }
}
