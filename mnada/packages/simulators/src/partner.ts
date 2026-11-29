import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type {
  AdapterResult, AdapterStatus, Capabilities, CollectionAdapter, CollectionRequest, PayoutAdapter, PayoutRequest,
  RefundRequest, StatementLine, StatusQuery, WebhookEvent, WebhookEventType,
} from '@mnada/adapters';
import { type CurrencyCode, type Money, money } from '@mnada/shared';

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
  kind: 'payout' | 'collection' | 'refund';
  externalRef: string;
  amount: Money;
  settledAmount: Money | null;
  state: 'pending' | 'succeeded' | 'failed';
  failReason?: string;
  statementAmount?: Money;
  occurredAt: Date;
}
export interface SignedWebhook { headers: Record<string, string>; body: Uint8Array }

/**
 * One simulated licensed partner, usable as both a PayoutAdapter and a CollectionAdapter.
 * Idempotent on the caller's key, like a real partner must be: repeating a call returns the original result and never moves money twice.
 */
export class SimulatedPartner implements PayoutAdapter, CollectionAdapter {
  private records = new Map<string, Record_>();
  private byRef = new Map<string, Record_>();
  private script: Behaviour[] = [];
  private seq = 0;
  private refSeq = 0;
  private readonly instance = randomBytes(3).toString('hex'); // real partner references are globally unique; so are ours
  private events: SignedWebhook[] = [];
  /** Counts of how many times each operation actually moved money at the partner (for double-pay assertions). */
  readonly moved = { payout: 0, collection: 0, refund: 0 };
  /** How many times each operation was CALLED (including repeats and timeouts), and what the partner was sent. */
  readonly calls = { payout: 0, collection: 0, refund: 0 };
  readonly payoutRequests: PayoutRequest[] = [];
  clock: () => Date = () => new Date();

  constructor(readonly adapterKey: string, private readonly secret = `sim-secret-${adapterKey}`, private readonly currencies: readonly CurrencyCode[] = ['UGX', 'KES', 'RWF', 'TZS']) {}

  /** Queue behaviours for the next calls (consumed in order across all operations). */
  next(...b: Behaviour[]): this { this.script.push(...b); return this; }

  capabilities(): Capabilities { return { rails: ['local_netting', 'bank'], currencies: this.currencies, statusByIdempotencyKey: true }; }

  // ------------------------------------------------------------ operations
  async instruct(req: PayoutRequest, idempotencyKey: string): Promise<AdapterResult> {
    this.calls.payout++; this.payoutRequests.push(req);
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

  private async run(kind: Record_['kind'], amount: Money, key: string, collection = false): Promise<AdapterResult> {
    const existing = this.records.get(key);
    if (existing) return { kind: 'accepted', externalRef: existing.externalRef }; // idempotent replay: same answer, no second movement
    const b = this.script.shift() ?? 'success';
    if (b === 'reject') return { kind: 'rejected', reason: 'simulated rejection' };
    if (b === 'timeout_before') throw new SimulatedTimeout();
    const externalRef = `${this.adapterKey}-${kind}-${this.instance}-${++this.refSeq}`;
    const rec: Record_ = { idempotencyKey: key, kind, externalRef, amount, settledAmount: null, state: 'pending', occurredAt: this.clock() };
    this.records.set(key, rec); this.byRef.set(externalRef, rec);
    this.moved[kind]++;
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
    for (const rec of this.records.values()) if (rec.state === 'pending' && rec.kind !== 'collection') this.settle(rec, 1, outcome);
  }
  private settle(rec: Record_, copies = 1, outcome: 'succeeded' | 'failed' = 'succeeded'): void {
    rec.state = outcome;
    if (outcome === 'failed') rec.failReason = 'simulated failure';
    rec.settledAmount ??= rec.amount;
    const type: WebhookEventType = outcome === 'failed' ? 'payout.failed' : rec.kind === 'refund' ? 'refund.succeeded' : 'payout.succeeded';
    for (let i = 0; i < copies; i++) this.emit({ eventId: `${rec.externalRef}:${type}`, type, externalRef: rec.externalRef, amount: rec.settledAmount, occurredAt: this.clock(), sequence: ++this.seq });
  }

  /** Simulates the buyer paying into the collection account (any amount, any time). */
  buyerPays(externalRef: string, amount: Money, copies = 1): void {
    const rec = this.byRef.get(externalRef);
    if (!rec) throw new Error(`unknown collection ${externalRef}`);
    rec.state = 'succeeded'; rec.settledAmount = amount;
    for (let i = 0; i < copies; i++) this.emit({ eventId: `${externalRef}:collection.received`, type: 'collection.received', externalRef, amount, occurredAt: this.clock(), sequence: ++this.seq });
  }

  /** For tests: the partner-side reference for one of our idempotency keys. */
  refFor(idempotencyKey: string): string | undefined { return this.records.get(idempotencyKey)?.externalRef; }

  // ------------------------------------------------------------ queries
  async status(q: StatusQuery): Promise<AdapterStatus> {
    const rec = this.records.get(q.idempotencyKey) ?? (q.externalRef ? this.byRef.get(q.externalRef) : undefined);
    if (!rec) return { kind: 'not_found' };
    if (rec.state === 'pending') return { kind: 'pending' };
    if (rec.state === 'failed') return { kind: 'failed', reason: rec.failReason ?? 'failed' };
    return { kind: 'succeeded', amount: rec.settledAmount ?? rec.amount, externalRef: rec.externalRef };
  }

  async statement(from: Date, to: Date): Promise<StatementLine[]> {
    return [...this.records.values()].filter((r) => r.state === 'succeeded' && r.occurredAt >= from && r.occurredAt <= to).map((r) => ({
      externalRef: r.externalRef, idempotencyKey: r.idempotencyKey, direction: r.kind === 'collection' ? 'in' : 'out',
      amount: r.statementAmount ?? r.settledAmount ?? r.amount, occurredAt: r.occurredAt, description: `${r.kind} ${r.idempotencyKey}`,
    }));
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
    if (!p) { p = new SimulatedPartner(adapterKey); this.partners.set(adapterKey, p); }
    return p;
  }
  payout(k: string): PayoutAdapter { return this.get(k); }
  collection(k: string): CollectionAdapter { return this.get(k); }
}
