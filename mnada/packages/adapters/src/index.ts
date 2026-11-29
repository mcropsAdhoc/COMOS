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
}

export interface Party { name: string; country: string }
export interface PayoutRequest {
  paymentId: string;
  amount: Money;
  reference: string;
  /** 'netting_residual' is a rebalancing transfer between partners: `amount` is what the receiving partner is credited,
   *  `debitCurrency` is the currency the sending partner is debited in (it converts at its own rate). */
  purpose?: 'customer_payout' | 'netting_residual';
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
export interface AdapterRegistry {
  payout(adapterKey: string): PayoutAdapter;
  collection(adapterKey: string): CollectionAdapter;
}
