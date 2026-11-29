import { createHmac, timingSafeEqual } from 'node:crypto';
import { CURRENCY_CODES, type CurrencyCode, type Money, money } from '@mnada/shared';
import type {
  BidRequest, BidResponse, CancelResult, LiquidityProvider, StablecoinQuote, StablecoinRail,
  AdapterResult, AdapterStatus, Capabilities, CollectionAdapter, CollectionRequest, PayoutAdapter, PayoutRequest, RefundRequest,
  StatementLine, StatusQuery, WebhookEvent, WebhookEventType,
} from './index.js';

/**
 * A scaffold for a real partner adapter. It is NOT any real partner's API: no real partner specification exists in this repository, and
 * inventing one would be guesswork presented as integration. It speaks Mnada's own reference wire protocol (docs/partners/wire-protocol.md),
 * which a partner, or a small gateway in front of a partner's own API, can implement. When a partner supplies its real specification, the work
 * is to change the request and response shapes in this one file (or a copy of it) and re-run the conformance suite against the partner's sandbox.
 *
 * What it does for every partner, whatever the wire format:
 *  - signs each request and verifies each response, so a spoofed answer is never believed;
 *  - sends our idempotency key on every write, and NEVER retries a write: a timeout is an unknown result, resolved by asking `status()`;
 *  - retries reads a couple of times with a short pause;
 *  - treats anything that is not a clear answer (network error, timeout, 5xx, bad signature, malformed body) as UNKNOWN by throwing;
 *  - treats a clear refusal (a 4xx with a reason) as a rejection, which is the only case where nothing was done;
 *  - reads amounts as digit strings into bigint, never as numbers;
 *  - refuses to talk to anything but https (except localhost, and only when asked for, for tests).
 */
export interface HttpPartnerConfig {
  adapterKey: string;
  baseUrl: string;
  /** Shared secret for request and response signatures and webhooks. Comes from the secret store, never from the repository. */
  secret: string;
  currencies: readonly CurrencyCode[];
  rails?: readonly string[];
  /** Stablecoin tokens this partner moves (empty: none). */
  tokens?: readonly string[];
  timeoutMs?: number;
  readRetries?: number;
  /** Tests only: allow plain http to localhost. */
  allowInsecureLocalhost?: boolean;
  /** Simulator and testnet only: host names (for example a compose service) allowed over plain http. Never set against a real partner. */
  allowInsecureHosts?: readonly string[];
  fetch?: typeof fetch;
}

export class PartnerProtocolError extends Error { constructor(message: string) { super(message); this.name = 'PartnerProtocolError'; } }

const sign = (secret: string, data: Uint8Array | string) => createHmac('sha256', secret).update(data).digest('hex');
const safeEqualHex = (a: string, b: string) => { const x = Buffer.from(a, 'hex'); const y = Buffer.from(b, 'hex'); return x.length === y.length && x.length > 0 && timingSafeEqual(x, y); };
const wireMoney = (m: Money) => ({ amount: m.amount.toString(), currency: m.currency });
function readMoney(v: unknown, what: string): Money {
  const o = v as { amount?: unknown; currency?: unknown } | null;
  if (!o || typeof o.amount !== 'string' || !/^\d{1,30}$/.test(o.amount) || typeof o.currency !== 'string' || !(CURRENCY_CODES as readonly string[]).includes(o.currency)) throw new PartnerProtocolError(`${what}: not a valid amount`);
  return money(BigInt(o.amount), o.currency as CurrencyCode);
}
const str = (v: unknown, what: string): string => { if (typeof v !== 'string' || v.length === 0 || v.length > 200) throw new PartnerProtocolError(`${what}: missing`); return v; };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class HttpPartnerAdapter implements PayoutAdapter, CollectionAdapter, StablecoinRail, LiquidityProvider {
  readonly adapterKey: string;
  private readonly base: URL; private readonly timeoutMs: number; private readonly readRetries: number; private readonly doFetch: typeof fetch;
  constructor(private readonly cfg: HttpPartnerConfig) {
    this.adapterKey = cfg.adapterKey; this.base = new URL(cfg.baseUrl);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(this.base.hostname);
    const allowedHost = (cfg.allowInsecureHosts ?? []).includes(this.base.hostname);
    if (this.base.protocol !== 'https:' && !((cfg.allowInsecureLocalhost && local || allowedHost) && this.base.protocol === 'http:')) throw new Error('a partner must be reached over https');
    if (cfg.secret.length < 16) throw new Error('the partner secret is too short');
    this.timeoutMs = cfg.timeoutMs ?? 10_000; this.readRetries = cfg.readRetries ?? 2; this.doFetch = cfg.fetch ?? fetch;
  }

  capabilities(): Capabilities { return { rails: this.cfg.rails ?? ['bank'], currencies: this.cfg.currencies, statusByIdempotencyKey: true, ...(this.cfg.tokens?.length ? { tokens: this.cfg.tokens } : {}) }; }

  /** One signed call. Throws on anything that is not a clear, authentic answer. Returns the status and parsed body of a clear one. */
  private async call(method: 'GET' | 'POST', path: string, opts: { body?: unknown; key?: string; query?: Record<string, string> } = {}): Promise<{ status: number; json: Record<string, unknown> }> {
    const url = new URL(path, this.base); for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);
    const payload = opts.body === undefined ? '' : JSON.stringify(opts.body);
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json', 'x-mnada-signature': sign(this.cfg.secret, method === 'POST' ? payload : `${url.pathname}${url.search}`) };
    if (opts.key) headers['idempotency-key'] = opts.key;
    const res = await this.doFetch(url, { method, headers, ...(method === 'POST' ? { body: payload } : {}), signal: AbortSignal.timeout(this.timeoutMs), redirect: 'error' });
    const raw = new Uint8Array(await res.arrayBuffer());
    const given = res.headers.get('x-mnada-signature') ?? '';
    if (!safeEqualHex(given, sign(this.cfg.secret, raw))) throw new PartnerProtocolError('the response signature is not valid');
    let json: Record<string, unknown>;
    try { json = JSON.parse(new TextDecoder().decode(raw)) as Record<string, unknown>; } catch { throw new PartnerProtocolError('the response is not JSON'); }
    if (res.status >= 500 || res.status === 429 || res.status === 408) throw new PartnerProtocolError(`the partner answered ${res.status}: result unknown`);
    return { status: res.status, json };
  }
  /** Reads are safe to repeat; writes never are. */
  private async read(path: string, query: Record<string, string>) {
    let last: unknown;
    for (let i = 0; i <= this.readRetries; i++) {
      try { return await this.call('GET', path, { query }); } catch (e) { last = e; if (i < this.readRetries) await wait(100 * (i + 1)); }
    }
    throw last;
  }

  private async write(path: string, key: string, body: unknown, ref = 'external_ref'): Promise<AdapterResult> {
    const { status, json } = await this.call('POST', path, { body, key });   // a throw here is an UNKNOWN result: the caller resolves it by status()
    if (status >= 200 && status < 300) return { kind: 'accepted', externalRef: str(json[ref], ref), ...(json.instructions && typeof json.instructions === 'object' ? { instructions: json.instructions as Record<string, string> } : {}) };
    if (status >= 400 && status < 500) return { kind: 'rejected', reason: typeof json.reason === 'string' ? json.reason.slice(0, 200) : `refused (${status})` };
    throw new PartnerProtocolError(`unexpected status ${status}`);
  }

  async instruct(req: PayoutRequest, idempotencyKey: string): Promise<AdapterResult> {
    return this.write('/v1/payouts', idempotencyKey, {
      payment_id: req.paymentId, amount: wireMoney(req.amount), reference: req.reference, purpose: req.purpose ?? 'customer_payout',
      ...(req.debitCurrency ? { debit_currency: req.debitCurrency } : {}), ...(req.rail ? { rail: req.rail } : {}), ...(req.token ? { token: req.token } : {}),
      ...(req.fundingPartner ? { funding_partner: req.fundingPartner } : {}), ...(req.agreedDebit ? { agreed_debit: wireMoney(req.agreedDebit) } : {}),
      originator: req.originator, beneficiary: req.beneficiary,
    });
  }
  async createCollection(req: CollectionRequest, idempotencyKey: string): Promise<AdapterResult> {
    return this.write('/v1/collections', idempotencyKey, { payment_id: req.paymentId, amount: wireMoney(req.amount), reference: req.reference, payer: req.payer });
  }
  async refund(req: RefundRequest, idempotencyKey: string): Promise<AdapterResult> {
    return this.write('/v1/refunds', idempotencyKey, { payment_id: req.paymentId, amount: wireMoney(req.amount), collection_ref: req.collectionRef, reference: req.reference });
  }

  async status(q: StatusQuery): Promise<AdapterStatus> {
    const { status, json } = await this.read('/v1/transfers/status', { idempotency_key: q.idempotencyKey, ...(q.externalRef ? { external_ref: q.externalRef } : {}) });
    if (status === 404) return { kind: 'not_found' };
    if (status !== 200) throw new PartnerProtocolError(`unexpected status ${status}`);
    switch (json.state) {
      case 'pending': return { kind: 'pending' };
      case 'failed': return { kind: 'failed', reason: typeof json.reason === 'string' ? json.reason.slice(0, 200) : 'failed' };
      case 'not_found': return { kind: 'not_found' };
      case 'succeeded': return { kind: 'succeeded', amount: readMoney(json.amount, 'amount'), externalRef: str(json.external_ref, 'external_ref'), ...(json.debited ? { debited: readMoney(json.debited, 'debited') } : {}) };
      default: throw new PartnerProtocolError('unknown transfer state');
    }
  }

  async statement(from: Date, to: Date): Promise<StatementLine[]> {
    const { status, json } = await this.read('/v1/statement', { from: from.toISOString(), to: to.toISOString() });
    if (status !== 200 || !Array.isArray(json.lines)) throw new PartnerProtocolError('bad statement');
    return (json.lines as Array<Record<string, unknown>>).map((l): StatementLine => ({
      externalRef: str(l.external_ref, 'external_ref'), ...(typeof l.idempotency_key === 'string' ? { idempotencyKey: l.idempotency_key } : {}),
      direction: l.direction === 'in' ? 'in' : l.direction === 'out' ? 'out' : (() => { throw new PartnerProtocolError('bad direction'); })(),
      amount: readMoney(l.amount, 'statement amount'), occurredAt: new Date(str(l.occurred_at, 'occurred_at')), description: typeof l.description === 'string' ? l.description.slice(0, 200) : '',
    }));
  }

  // ---- stablecoin leg: the provider answers a price, and says honestly whether a transfer can still be stopped
  async quote(token: string): Promise<StablecoinQuote> {
    const { status, json } = await this.read('/v1/stablecoin/quote', { token });
    if (status !== 200) throw new PartnerProtocolError(`no quote (status ${status})`);
    const price = str(json.price, 'price'); if (!/^\d{1,12}(\.\d{1,18})?$/.test(price)) throw new PartnerProtocolError('price is not plain decimal text');
    return { token: str(json.token, 'token'), price, asOf: new Date(str(json.as_of, 'as_of')) };
  }
  /** Not retried: a cancel that gets no clear answer is unknown, and "unknown" never allows a fallback. */
  async cancel(idempotencyKey: string): Promise<CancelResult> {
    const { status, json } = await this.call('POST', '/v1/transfers/cancel', { body: { idempotency_key: idempotencyKey }, key: idempotencyKey });
    if (status === 404) return 'not_found';
    if (status !== 200 || !['cancelled', 'too_late', 'not_found'].includes(String(json.result))) throw new PartnerProtocolError('unclear answer to a cancel');
    return json.result as CancelResult;
  }

  // ---- liquidity auction: one private bid per request
  async requestBid(req: BidRequest): Promise<BidResponse> {
    const { status, json } = await this.call('POST', '/v1/bids', { body: { auction_id: req.auctionId, amount: wireMoney(req.amount), debit_currency: req.debitCurrency, deadline: req.deadline.toISOString() }, key: `bid:${req.auctionId}` });
    if (status !== 200) throw new PartnerProtocolError(`bid request answered ${status}`);
    if (json.kind === 'no_bid') return { kind: 'no_bid', reason: typeof json.reason === 'string' ? json.reason.slice(0, 200) : 'declined' };
    if (json.kind !== 'bid') throw new PartnerProtocolError('unclear answer to a bid request');
    const at = new Date(str(json.valid_until, 'valid_until')); if (Number.isNaN(at.getTime())) throw new PartnerProtocolError('bad time');
    return { kind: 'bid', debit: readMoney(json.debit, 'debit'), validUntil: at, providerRef: str(json.provider_ref, 'provider_ref') };
  }

  verifyWebhook(headers: Record<string, string | undefined>, body: Uint8Array): WebhookEvent {
    if (!safeEqualHex(headers['x-mnada-signature'] ?? '', sign(this.cfg.secret, body))) throw new PartnerProtocolError('invalid webhook signature');
    const j = JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>;
    const type = j.type as WebhookEventType;
    if (!['collection.received', 'payout.succeeded', 'payout.failed', 'refund.succeeded'].includes(type)) throw new PartnerProtocolError('unknown webhook type');
    const at = new Date(str(j.occurredAt, 'occurredAt')); if (Number.isNaN(at.getTime())) throw new PartnerProtocolError('bad time');
    if (typeof j.sequence !== 'number' || !Number.isInteger(j.sequence)) throw new PartnerProtocolError('bad sequence');
    return { eventId: str(j.eventId, 'eventId'), type, externalRef: str(j.externalRef, 'externalRef'), occurredAt: at, sequence: j.sequence, ...(j.amount ? { amount: readMoney(j.amount, 'amount') } : {}) };
  }
}
