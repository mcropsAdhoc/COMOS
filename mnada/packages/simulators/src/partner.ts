import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type {
  AdapterResult, AdapterStatus, Capabilities, CollectionAdapter, CollectionRequest, PayoutAdapter, PayoutRequest,
  RefundRequest, BidRequest, BidResponse, LiquidityProvider, StablecoinQuote, StablecoinRail, CancelResult, StatementLine, StatusQuery, WebhookEvent, WebhookEventType,
} from '@mnada/adapters';
import { type CurrencyCode, decimalsOf, type Money, money } from '@mnada/shared';

export class SimulatedTimeout extends Error {
  constructor() { super('partner call timed out (simulated)'); this.name = 'SimulatedTimeout'; }
}

/** What the simulated partner does on the next call of each kind (plan §7: the eight failure modes). */
export type Behaviour =
  | 'success'             // accepted; the final result is reported once settle() is called
  | 'instant'             // accepted and settled immediately
  | 'delay'               // accepted, stays pending until settle()
  | 'reject'              // refused up front
  | 'timeout_before'      // we time out; the partner never saw the request
  | 'timeout_after'       // we time out; the partner DID process it (the dangerous case)
  | 'duplicate_webhook'   // like instant, but the result webhook is delivered five times
  | 'out_of_order'        // the result webhook is emitted before the acceptance response is returned
  | 'wrong_amount'        // settles for a different amount than requested
  | 'statement_mismatch'; // settles correctly, but the statement later shows a different amount

interface Record_ {
  idempotencyKey: string;
  kind: 'payout' | 'collection' | 'refund' | 'residual' | 'credit' | 'debit';
  externalRef: string;
  amount: Money;
  settledAmount: Money | null;
  /** For residual transfers: what the sender was debited, in its own currency. */
  debited?: Money;
  peerKey?: string;
  state: 'pending' | 'succeeded' | 'failed';
  failReason?: string;
  statementAmount?: Money;
  occurredAt: Date;
  chain?: ChainBehaviour;
  /** Liquidity auction: the partner debited for this transfer (it gets a matching line on its statement). */
  fundingKey?: string;
  /** Stablecoin only: false while the provider has not yet put the transfer on the chain (it can still be cancelled). */
  broadcast?: boolean;
}
export interface SignedWebhook { headers: Record<string, string>; body: Uint8Array }

/**
 * One simulated licensed partner, usable as both a PayoutAdapter and a CollectionAdapter.
 * Idempotent on the caller's key, like a real partner must be: repeating a call returns the original result and never moves money twice.
 */
/** What the chain does with the NEXT stablecoin transfer. */
export type ChainBehaviour = 'ok' | 'chain_failed' | 'stuck' | 'held';

export class SimulatedPartner implements PayoutAdapter, CollectionAdapter, StablecoinRail, LiquidityProvider {
  protected records = new Map<string, Record_>();
  private byRef = new Map<string, Record_>();
  private script: Behaviour[] = [];
  private seq = 0;
  private refSeq = 0;
  private readonly instance = randomBytes(3).toString('hex'); // real partner references are globally unique; so are ours
  private events: SignedWebhook[] = [];
  /** Counts of how many times each operation actually moved money at the partner (for double-pay assertions). */
  readonly moved = { payout: 0, collection: 0, refund: 0, residual: 0 };
  /** How many times each operation was CALLED (including repeats and timeouts), and what the partner was sent. */
  readonly calls = { payout: 0, collection: 0, refund: 0, residual: 0 };
  /** Registry hook so a residual sent by this partner is credited to the receiving partner. */
  peer: (adapterKey: string) => SimulatedPartner | undefined = () => undefined;
  private settlementRates = new Map<string, string>([['UGX>KES', '0.0345'], ['KES>UGX', '28.9']]);
  private injected: StatementLine[] = [];
  private hidden = new Set<string>();
  readonly payoutRequests: PayoutRequest[] = [];
  clock: () => Date = () => new Date();
  private bidBps: number | null = null;
  private bidScript: Array<'no_bid' | 'timeout' | { debit: bigint }> = [];
  private bidValidityMs = 3_600_000;
  private extraDebit = 0n;
  readonly bidRequests: BidRequest[] = [];
  private stablecoinToken: string | null = null;
  private peg = '1.0000';
  private chainScript: ChainBehaviour[] = [];
  /** Test control: stablecoin requests were sent to this partner (by key), whether or not they moved money. */
  readonly stablecoinCalls: string[] = [];

  constructor(readonly adapterKey: string, private readonly secret = `sim-secret-${adapterKey}`, private readonly currencies: readonly CurrencyCode[] = ['UGX', 'KES', 'RWF', 'TZS']) {}

  /** Queue behaviours for the next calls (consumed in order across all operations). */
  next(...b: Behaviour[]): this { this.script.push(...b); return this; }

  capabilities(): Capabilities {
    return { rails: this.stablecoinToken ? ['local_netting', 'bank', 'stablecoin'] : ['local_netting', 'bank'], currencies: this.currencies, statusByIdempotencyKey: true, ...(this.stablecoinToken ? { tokens: [this.stablecoinToken] } : {}) };
  }

  // ------------------------------------------------------------ liquidity provider (M8)
  /** Test control: this partner bids at its own conversion rate plus this margin (in basis points). */
  enableLiquidity(marginBps: number): this { this.bidBps = marginBps; return this; }
  nextBid(...b: Array<'no_bid' | 'timeout' | { debit: bigint }>): this { this.bidScript.push(...b); return this; }
  setBidValidity(ms: number): this { this.bidValidityMs = ms; return this; }
  /** Test control: the provider charges more than it bid when it executes. */
  overchargeBy(minor: bigint): this { this.extraDebit = minor; return this; }
  async requestBid(req: BidRequest): Promise<BidResponse> {
    this.bidRequests.push(req);
    const scripted = this.bidScript.shift();
    if (scripted === 'timeout') throw new SimulatedTimeout();
    if (scripted === 'no_bid' || (scripted === undefined && this.bidBps === null)) return { kind: 'no_bid', reason: 'no appetite (simulated)' };
    let debit: Money;
    if (scripted) debit = money(scripted.debit, req.debitCurrency);
    else { const base = this.convertDebit(req.amount, req.debitCurrency); debit = money((base.amount * BigInt(10_000 + (this.bidBps ?? 0)) + 9_999n) / 10_000n, req.debitCurrency); }
    return { kind: 'bid', debit, validUntil: new Date(this.clock().getTime() + this.bidValidityMs), providerRef: `${this.adapterKey}-bid-${this.instance}-${req.auctionId.slice(0, 8)}` };
  }
  /** This partner is debited because a provider executed a transfer on its behalf (an outgoing line on its statement). */
  receiveDebit(externalRef: string, amount: Money): void {
    const rec: Record_ = { idempotencyKey: externalRef, kind: 'debit', externalRef, amount, settledAmount: amount, state: 'succeeded', occurredAt: this.clock() };
    this.records.set(externalRef, rec); this.byRef.set(externalRef, rec);
  }

  // ------------------------------------------------------------ stablecoin leg (M7)
  /** Test control: this partner is a provider for the given testnet token. */
  enableStablecoin(token: string): this { this.stablecoinToken = token; return this; }
  /** Test control for the conformance suite: the next bid request is declined. */
  declineNextBid(): void { this.bidScript.push('no_bid'); }
  nextChain(...b: ChainBehaviour[]): this { this.chainScript.push(...b); return this; }
  /** Test control: the token's market price (decimal string). */
  setPeg(price: string): this { this.peg = price; return this; }
  async quote(token: string): Promise<StablecoinQuote> {
    if (token !== this.stablecoinToken) throw new Error(`token ${token} is not supported (simulated)`);
    return { token, price: this.peg, asOf: this.clock() };
  }
  async cancel(idempotencyKey: string): Promise<CancelResult> {
    const rec = this.records.get(idempotencyKey);
    if (!rec) return 'not_found';
    if (rec.state === 'pending' && rec.broadcast === false) { rec.state = 'failed'; rec.failReason = 'cancelled before broadcast'; return 'cancelled'; }
    if (rec.state === 'failed') return 'cancelled';   // it failed on its own: it will never execute
    return 'too_late';
  }

  // ------------------------------------------------------------ operations
  async instruct(req: PayoutRequest, idempotencyKey: string): Promise<AdapterResult> {
    this.payoutRequests.push(req);
    if (req.purpose === 'netting_residual') {
      this.calls.residual++;
      return this.run('residual', req.amount, idempotencyKey, false, req);
    }
    this.calls.payout++;
    return this.run('payout', req.amount, idempotencyKey);
  }
  async createCollection(req: CollectionRequest, idempotencyKey: string): Promise<AdapterResult> {
    this.calls.collection++;
    const r = await this.run('collection', req.amount, idempotencyKey, true);
    return r.kind === 'accepted' ? { ...r, instructions: { pay_to: `SIM-${this.adapterKey}`, reference: req.reference } } : r;
  }
  async refund(req: RefundRequest, idempotencyKey: string): Promise<AdapterResult> {
    this.calls.refund++;
    return this.run('refund', req.amount, idempotencyKey);
  }

  private async run(kind: Record_['kind'], amount: Money, key: string, collection = false, req?: PayoutRequest): Promise<AdapterResult> {
    const existing = this.records.get(key);
    if (existing) return { kind: 'accepted', externalRef: existing.externalRef }; // idempotent replay: same answer, no second movement
    const isStable = req?.rail === 'stablecoin';
    if (isStable) {
      this.stablecoinCalls.push(key);
      if (!this.stablecoinToken || req?.token !== this.stablecoinToken) return { kind: 'rejected', reason: 'token not supported (simulated)' };
    }
    const b = this.script.shift() ?? 'success';
    if (b === 'reject') return { kind: 'rejected', reason: 'simulated rejection' };
    if (b === 'timeout_before') throw new SimulatedTimeout();
    const externalRef = `${this.adapterKey}-${kind}-${this.instance}-${++this.refSeq}`;
    const rec: Record_ = { idempotencyKey: key, kind, externalRef, amount, settledAmount: null, state: 'pending', occurredAt: this.clock() };
    this.records.set(key, rec); this.byRef.set(externalRef, rec);
    if (isStable) { rec.chain = this.chainScript.shift() ?? 'ok'; rec.broadcast = rec.chain !== 'held'; }
    if (kind === 'payout' || kind === 'collection' || kind === 'refund' || kind === 'residual') this.moved[kind]++;
    if (req?.purpose === 'netting_residual') {
      const peerKey = req.beneficiary.accountDetails.adapter_key;
      if (peerKey) rec.peerKey = peerKey;
      rec.debited = req.agreedDebit ? money(req.agreedDebit.amount + this.extraDebit, req.agreedDebit.currency) : this.convertDebit(amount, req.debitCurrency ?? amount.currency);
      if (req.fundingPartner) rec.fundingKey = req.fundingPartner;
    }
    if (collection) { // a collection settles when the buyer pays: see buyerPays()
      if (b === 'timeout_after') throw new SimulatedTimeout(); // created at the partner, but our response was lost
      return { kind: 'accepted', externalRef };
    }
    if (b === 'out_of_order') { this.settle(rec); return { kind: 'accepted', externalRef }; }
    if (b === 'instant' || b === 'timeout_after' || b === 'duplicate_webhook' || b === 'wrong_amount' || b === 'statement_mismatch') {
      if (b === 'wrong_amount') rec.settledAmount = money(amount.amount + 1n, amount.currency);
      if (b === 'statement_mismatch') rec.statementAmount = money(amount.amount - 1n, amount.currency);
      this.settle(rec, b === 'duplicate_webhook' ? 5 : 1);
      if (b === 'timeout_after') throw new SimulatedTimeout();
    }
    return { kind: 'accepted', externalRef };
  }

  /** The partner finishes pending payouts/refunds (success) or fails them. */
  settleAll(outcome: 'succeeded' | 'failed' = 'succeeded'): void {
    for (const rec of this.records.values()) {
      if (rec.state !== 'pending' || rec.kind === 'collection' || rec.chain === 'stuck') continue;   // a stuck chain transfer never confirms by itself
      if (rec.chain === 'chain_failed') { this.settle(rec, 1, 'failed'); rec.failReason = 'chain transaction reverted; funds returned to the sender'; continue; }
      this.settle(rec, 1, outcome);
    }
  }
  /** The partner converts at ITS rate at execution time: debit = credit / rate, rounded up, in the sender's currency. */
  protected convertDebit(credit: Money, debitCurrency: CurrencyCode): Money {
    if (debitCurrency === credit.currency) return credit;
    const rate = this.settlementRates.get(`${debitCurrency}>${credit.currency}`);
    if (!rate) throw new Error(`no simulated settlement rate ${debitCurrency}>${credit.currency}`);
    const [whole = '0', frac = ''] = rate.split('.');
    const num = BigInt(whole + frac) * 10n ** BigInt(decimalsOf(credit.currency));
    const den = 10n ** BigInt(frac.length) * 10n ** BigInt(decimalsOf(debitCurrency));
    return money((credit.amount * den + num - 1n) / num, debitCurrency);
  }
  /** Test control: the rate this partner will convert at when the transfer executes. */
  setSettlementRate(from: CurrencyCode, to: CurrencyCode, rate: string): void { this.settlementRates.set(`${from}>${to}`, rate); }

  /** Test control: a misbehaving partner pays a transfer it had agreed to cancel (what reconciliation exists to catch). */
  payAnyway(idempotencyKey: string): void { const r = this.records.get(idempotencyKey); if (r) { r.state = 'succeeded'; r.settledAmount = r.amount; r.occurredAt = this.clock(); } }
  /** Test control: a stuck chain transfer finally confirms (after Mnada was told it was too late to cancel). */
  confirmStuck(idempotencyKey: string): void { const r = this.records.get(idempotencyKey); if (r?.state === 'pending') { r.chain = 'ok'; this.settle(r); } }

  private settle(rec: Record_, copies = 1, outcome: 'succeeded' | 'failed' = 'succeeded'): void {
    rec.state = outcome;
    if (outcome === 'succeeded' && rec.kind === 'residual' && rec.peerKey) {
      this.peer(rec.peerKey)?.receiveCredit(`${rec.externalRef}:credit`, rec.settledAmount ?? rec.amount);
      if (rec.fundingKey && rec.debited) this.peer(rec.fundingKey)?.receiveDebit(`${rec.externalRef}:debit`, rec.debited);
    }
    if (outcome === 'failed') rec.failReason = 'simulated failure';
    rec.settledAmount ??= rec.amount;
    const type: WebhookEventType = outcome === 'failed' ? 'payout.failed' : rec.kind === 'refund' ? 'refund.succeeded' : 'payout.succeeded';
    for (let i = 0; i < copies; i++) this.emit({ eventId: `${rec.externalRef}:${type}`, type, externalRef: rec.externalRef, amount: rec.settledAmount, occurredAt: this.clock(), sequence: ++this.seq });
  }

  /** This partner is credited by another partner's residual transfer (an incoming line on its statement). */
  receiveCredit(externalRef: string, amount: Money): void {
    const rec: Record_ = { idempotencyKey: externalRef, kind: 'credit', externalRef, amount, settledAmount: amount, state: 'succeeded', occurredAt: this.clock() };
    this.records.set(externalRef, rec); this.byRef.set(externalRef, rec);
  }
  /** For tests: the partner's statement leaves out something it did process. */
  hideFromStatement(externalRef: string): void { this.hidden.add(externalRef); }
  /** For tests: a line on the partner's statement that Mnada never instructed (scenario 9). */
  injectStatementLine(line: StatementLine): void { this.injected.push(line); }

  /** Simulates the buyer paying into the collection account (any amount, any time). */
  buyerPays(externalRef: string, amount: Money, copies = 1): void {
    const rec = this.byRef.get(externalRef);
    if (!rec) throw new Error(`unknown collection ${externalRef}`);
    rec.state = 'succeeded'; rec.settledAmount = amount;
    for (let i = 0; i < copies; i++) this.emit({ eventId: `${externalRef}:collection.received`, type: 'collection.received', externalRef, amount, occurredAt: this.clock(), sequence: ++this.seq });
  }

  /** What a pretend bank screen needs: collections waiting for a buyer to pay, and transfers waiting to complete. */
  pendingCollections(): Array<{ externalRef: string; idempotencyKey: string; amount: Money }> {
    return [...this.records.values()].filter((r) => r.kind === 'collection' && r.state === 'pending').map((r) => ({ externalRef: r.externalRef, idempotencyKey: r.idempotencyKey, amount: r.amount }));
  }
  pendingTransfers(): number { return [...this.records.values()].filter((r) => r.state === 'pending' && r.kind !== 'collection' && r.chain !== 'stuck').length; }
  /** For tests: the partner-side reference for one of our idempotency keys. */
  refFor(idempotencyKey: string): string | undefined { return this.records.get(idempotencyKey)?.externalRef; }

  // ------------------------------------------------------------ queries
  async status(q: StatusQuery): Promise<AdapterStatus> {
    const rec = this.records.get(q.idempotencyKey) ?? (q.externalRef ? this.byRef.get(q.externalRef) : undefined);
    if (!rec) return { kind: 'not_found' };
    if (rec.state === 'pending') return { kind: 'pending' };
    if (rec.state === 'failed') return { kind: 'failed', reason: rec.failReason ?? 'failed' };
    return { kind: 'succeeded', amount: rec.settledAmount ?? rec.amount, externalRef: rec.externalRef, ...(rec.debited ? { debited: rec.debited } : {}) };
  }

  async statement(from: Date, to: Date): Promise<StatementLine[]> {
    const lines = [...this.records.values()].filter((r) => r.state === 'succeeded' && !this.hidden.has(r.externalRef) && r.occurredAt >= from && r.occurredAt <= to).map((r): StatementLine => ({
      externalRef: r.externalRef, idempotencyKey: r.idempotencyKey, direction: r.kind === 'collection' || r.kind === 'credit' ? 'in' : 'out',
      // A residual's statement line is the sender's DEBIT, in the sender's currency.
      amount: r.statementAmount ?? (r.kind === 'residual' && r.debited ? r.debited : r.settledAmount ?? r.amount),
      occurredAt: r.occurredAt, description: `${r.kind} ${r.idempotencyKey}`,
    }));
    return [...lines, ...this.injected.filter((l) => l.occurredAt >= from && l.occurredAt <= to)];
  }

  // ------------------------------------------------------------ webhooks
  private emit(e: WebhookEvent): void {
    const body = new TextEncoder().encode(JSON.stringify({ ...e, occurredAt: e.occurredAt.toISOString(), amount: e.amount ? { amount: e.amount.amount.toString(), currency: e.amount.currency } : undefined }));
    this.events.push({ headers: { 'x-mnada-signature': createHmac('sha256', this.secret).update(body).digest('hex') }, body });
  }
  /** Webhooks the partner would have sent since the last drain. */
  drainWebhooks(): SignedWebhook[] { const e = this.events; this.events = []; return e; }

  verifyWebhook(headers: Record<string, string | undefined>, body: Uint8Array): WebhookEvent {
    const sig = headers['x-mnada-signature'] ?? '';
    const expected = createHmac('sha256', this.secret).update(body).digest();
    const given = Buffer.from(sig, 'hex');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new Error('invalid webhook signature');
    const j = JSON.parse(new TextDecoder().decode(body)) as { eventId: string; type: WebhookEventType; externalRef: string; amount?: { amount: string; currency: CurrencyCode }; occurredAt: string; sequence: number };
    return { eventId: j.eventId, type: j.type, externalRef: j.externalRef, occurredAt: new Date(j.occurredAt), sequence: j.sequence,
      ...(j.amount ? { amount: money(BigInt(j.amount.amount), j.amount.currency) } : {}) };
  }

  /** For tests: forge a webhook with a wrong signature. */
  forge(body: object): SignedWebhook { return { headers: { 'x-mnada-signature': '00'.repeat(32) }, body: new TextEncoder().encode(JSON.stringify(body)) }; }
}

export class SimulatedRegistry {
  private partners = new Map<string, SimulatedPartner>();
  get(adapterKey: string): SimulatedPartner {
    let p = this.partners.get(adapterKey);
    if (!p) { p = new SimulatedPartner(adapterKey); p.peer = (k) => this.get(k); this.partners.set(adapterKey, p); }
    return p;
  }
  payout(k: string): PayoutAdapter { return this.get(k); }
  collection(k: string): CollectionAdapter { return this.get(k); }
  stablecoin(k: string): StablecoinRail { return this.get(k); }
  liquidity(k: string): LiquidityProvider { return this.get(k); }
}
