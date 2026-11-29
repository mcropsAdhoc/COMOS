import type { CurrencyCode, Money } from '@mnada/shared';

/**
 * Adapter interfaces (plan §7). Every external call goes through one of these, each with a simulator.
 * No real provider API is assumed here: real integrations wait for partner specifications and sandbox access.
 */
export type ScreeningOutcome = 'clear' | 'review' | 'hit' | 'unknown';

export interface ScreeningRequest {
  subjectType: 'organisation' | 'beneficiary';
  subjectId: string;
  name: string;
  country: string;
}
export interface ScreeningResponse {
  outcome: ScreeningOutcome;
  reasons: string[];
  providerRef: string;
}
export interface ScreeningProvider {
  readonly name: string;
  /** A thrown error or timeout means "unknown": callers must treat it as not clear. */
  screen(req: ScreeningRequest, signal?: AbortSignal): Promise<ScreeningResponse>;
}

// ------------------------------------------------------------------ FX
export interface FxRate {
  /** Decimal string of destination major units per 1 source major unit, e.g. "0.0345". Never a float. */
  rate: string;
  asOf: Date;
  source: string;
}
export interface FxRateProvider {
  readonly name: string;
  getRate(pair: { from: CurrencyCode; to: CurrencyCode }): Promise<FxRate>;
}

// ------------------------------------------------------------------ partners (collection and payout)
export interface Capabilities {
  rails: readonly string[];
  currencies: readonly CurrencyCode[];
  /** True if status can be looked up by our idempotency key (needed to resolve a timeout safely). */
  statusByIdempotencyKey: boolean;
  /** Stablecoin tokens the partner can move (testnet or approved sandbox tokens only). Empty or absent: no stablecoin leg. */
  tokens?: readonly string[];
}

export interface Party { name: string; country: string }
export interface PayoutRequest {
  paymentId: string;
  amount: Money;
  reference: string;
  /** 'netting_residual' is a rebalancing transfer between partners: `amount` is what the receiving partner is credited,
   *  `debitCurrency` is the currency the sending partner is debited in (it converts at its own rate). */
  purpose?: 'customer_payout' | 'netting_residual';
  /** The rail Mnada chose for this transfer. A partner that lists several rails must be told which. */
  rail?: 'bank' | 'papss' | 'stablecoin';
  /** For rail 'stablecoin': the token the corridor approves. The partner converts to and from it; Mnada never holds the token or its keys. */
  token?: string;
  /** Liquidity auction: the partner whose account is debited, and the all-in debit the winning bid committed to. The executor must not charge more. */
  fundingPartner?: string;
  agreedDebit?: Money;
  debitCurrency?: CurrencyCode;
  /** Travel-rule data travels with every transfer (plan §9). */
  originator: Party & { registrationNumber: string };
  beneficiary: Party & { payoutMethod: 'bank' | 'mobile_money'; accountDetails: Record<string, string> };
}
export interface CollectionRequest {
  paymentId: string;
  amount: Money;
  reference: string;
  payer: Party & { registrationNumber: string };
}
export interface RefundRequest { paymentId: string; amount: Money; collectionRef: string; reference: string }

/** A thrown error or timeout is NOT a failure: callers must treat it as "unknown" and resolve it by querying status. */
export type AdapterResult =
  | { kind: 'accepted'; externalRef: string; instructions?: Record<string, string> }
  | { kind: 'rejected'; reason: string };

export type AdapterStatus =
  | { kind: 'pending' }
  | { kind: 'succeeded'; amount: Money; externalRef: string; /** what the sender was actually debited, for residual transfers */ debited?: Money }
  | { kind: 'failed'; reason: string }
  | { kind: 'not_found' };

export interface StatusQuery { idempotencyKey: string; externalRef?: string }

export interface StatementLine {
  externalRef: string;
  idempotencyKey?: string;
  direction: 'in' | 'out';
  amount: Money;
  occurredAt: Date;
  description: string;
}

export type WebhookEventType = 'collection.received' | 'payout.succeeded' | 'payout.failed' | 'refund.succeeded';
export interface WebhookEvent {
  eventId: string;
  type: WebhookEventType;
  externalRef: string;
  amount?: Money;
  occurredAt: Date;
  /** Partner-side ordering hint; events may still arrive out of order. */
  sequence: number;
}

export interface PartnerBase {
  readonly adapterKey: string;
  capabilities(): Capabilities;
  status(q: StatusQuery): Promise<AdapterStatus>;
  statement(from: Date, to: Date): Promise<StatementLine[]>;
  /** Throws if the signature is invalid. */
  verifyWebhook(headers: Record<string, string | undefined>, body: Uint8Array): WebhookEvent;
}
export interface PayoutAdapter extends PartnerBase {
  instruct(req: PayoutRequest, idempotencyKey: string): Promise<AdapterResult>;
}
export interface CollectionAdapter extends PartnerBase {
  createCollection(req: CollectionRequest, idempotencyKey: string): Promise<AdapterResult>;
  refund(req: RefundRequest, idempotencyKey: string): Promise<AdapterResult>;
}

// ------------------------------------------------------------------ stablecoin leg (plan §7, M7)
export interface StablecoinQuote {
  token: string;
  /** Market price of the token in its reference currency as a decimal string, for example "0.9993". Never a float. */
  price: string;
  asOf: Date;
}
/** 'cancelled': it will never execute. 'too_late': it executed or is on the chain and may still confirm. 'not_found': the partner has no record. */
export type CancelResult = 'cancelled' | 'too_late' | 'not_found';

/**
 * The stablecoin leg, run entirely by a licensed provider: it takes our instruction (a PayoutRequest with rail 'stablecoin'),
 * converts at the source end, moves the token on chain, converts at the destination end, and reports one result.
 * Mnada holds no token and no private key. Instructing, status, statements and webhooks behave exactly like any payout partner,
 * which is why a failed chain transfer can be resolved by the same "ask by our key" rule.
 */
export interface StablecoinRail extends PayoutAdapter {
  quote(token: string): Promise<StablecoinQuote>;
  /** Asks the provider to stop a transfer that has not been broadcast. Only 'cancelled' makes it safe to send the money another way. */
  cancel(idempotencyKey: string): Promise<CancelResult>;
}

// ------------------------------------------------------------------ liquidity auction (M8)
export interface BidRequest {
  auctionId: string;
  /** What the creditor partner must receive, exactly, in its currency. */
  amount: Money;
  /** The currency the debtor partner is debited in. The bid is the all-in debit in this currency: price, conversion and fees included. */
  debitCurrency: CurrencyCode;
  deadline: Date;
}
export type BidResponse =
  | { kind: 'bid'; debit: Money; validUntil: Date; providerRef: string }
  | { kind: 'no_bid'; reason: string };
/**
 * An approved liquidity provider. It bids once, privately, and if it wins it executes the transfer like any payout partner
 * (instruct, status by our key, statements, webhooks), so every rule for unknown results and reconciliation applies to it unchanged.
 */
export interface LiquidityProvider extends PayoutAdapter {
  requestBid(req: BidRequest): Promise<BidResponse>;
}

export interface AdapterRegistry {
  payout(adapterKey: string): PayoutAdapter;
  collection(adapterKey: string): CollectionAdapter;
  stablecoin(adapterKey: string): StablecoinRail;
  liquidity(adapterKey: string): LiquidityProvider;
}
export { HttpPartnerAdapter, PartnerProtocolError, type HttpPartnerConfig } from './http.js';
