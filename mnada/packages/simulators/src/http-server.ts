import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AdapterResult, PayoutRequest } from '@mnada/adapters';
import { CURRENCY_CODES, type CurrencyCode, type Money, money } from '@mnada/shared';
import { SimulatedPartner, SimulatedTimeout } from './partner.js';

const sig = (secret: string, data: Uint8Array | string) => createHmac('sha256', secret).update(data).digest('hex');
const wire = (m: Money) => ({ amount: m.amount.toString(), currency: m.currency });
const unwire = (v: unknown): Money => { const o = v as { amount: string; currency: string }; if (!(CURRENCY_CODES as readonly string[]).includes(o.currency)) throw new Error('bad currency'); return money(BigInt(o.amount), o.currency as CurrencyCode); };

export interface FakePartnerServer {
  url: string;
  /** How many times each route was called: a write must never be called twice for one instruction. */
  hits: Record<string, number>;
  /** The next call answers with this status (and nothing else is done). */
  failNext(status: number): void;
  /** The next response carries a signature that is wrong. */
  corruptNextSignature(): void;
  /** The next response takes this long. */
  delayNext(ms: number): void;
  close(): Promise<void>;
}

/**
 * A local HTTP server that speaks Mnada's reference wire protocol (docs/partners/wire-protocol.md) in front of a SimulatedPartner.
 * It exists so the HTTP adapter can be exercised over a real network connection, including the cases that matter: a connection cut before or
 * after the partner acted, a 503, a wrong signature, a slow answer. It is a test double for the PROTOCOL, not a model of any real partner.
 */
export async function startFakePartnerServer(sim: SimulatedPartner, secret: string, opts: { host?: string; port?: number; extra?: (req: IncomingMessage, res: ServerResponse, url: URL, body: Buffer) => Promise<boolean> } = {}): Promise<FakePartnerServer> {
  const hits: Record<string, number> = {}; let failStatus: number | null = null; let corrupt = false; let delay = 0;
  const readBody = (req: IncomingMessage) => new Promise<Buffer>((res) => { const c: Buffer[] = []; req.on('data', (d: Buffer) => c.push(d)); req.on('end', () => res(Buffer.concat(c))); });
  const reply = async (res: ServerResponse, status: number, body: object) => {
    if (delay) { const d = delay; delay = 0; await new Promise((r) => setTimeout(r, d)); }
    const raw = Buffer.from(JSON.stringify(body)); const s = sig(secret, raw);
    res.writeHead(status, { 'content-type': 'application/json', 'x-mnada-signature': corrupt ? s.replace(/^./, s[0] === '0' ? '1' : '0') : s }); corrupt = false; res.end(raw);
  };
  const accepted = (r: AdapterResult) => r.kind === 'accepted' ? { status: 202, body: { external_ref: r.externalRef, ...(r.instructions ? { instructions: r.instructions } : {}) } } : { status: 422, body: { reason: r.reason } };

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x'); const route = `${req.method} ${url.pathname}`; hits[route] = (hits[route] ?? 0) + 1;
    const raw = await readBody(req);
    if (opts.extra && (await opts.extra(req, res, url, raw))) return;     // mock-only routes (a pretend bank screen, controls): never part of the protocol
    const expected = sig(secret, req.method === 'POST' ? raw : `${url.pathname}${url.search}`);
    const given = Buffer.from(String(req.headers['x-mnada-signature'] ?? ''), 'hex'); const want = Buffer.from(expected, 'hex');
    if (given.length !== want.length || !timingSafeEqual(given, want)) return reply(res, 401, { reason: 'bad request signature' });
    if (failStatus) { const s = failStatus; failStatus = null; return reply(res, s, { reason: 'simulated outage' }); }
    const key = String(req.headers['idempotency-key'] ?? '');
    try {
      const b = raw.length ? JSON.parse(raw.toString()) : {};
      if (route === 'POST /v1/payouts') {
        const q: PayoutRequest = { paymentId: b.payment_id, amount: unwire(b.amount), reference: b.reference, purpose: b.purpose, originator: b.originator, beneficiary: b.beneficiary,
          ...(b.debit_currency ? { debitCurrency: b.debit_currency } : {}), ...(b.rail ? { rail: b.rail } : {}), ...(b.token ? { token: b.token } : {}),
          ...(b.funding_partner ? { fundingPartner: b.funding_partner } : {}), ...(b.agreed_debit ? { agreedDebit: unwire(b.agreed_debit) } : {}) };
        const a = accepted(await sim.instruct(q, key)); return reply(res, a.status, a.body);
      }
      if (route === 'POST /v1/collections') {
        const a = accepted(await sim.createCollection({ paymentId: b.payment_id, amount: unwire(b.amount), reference: b.reference, payer: b.payer }, key)); return reply(res, a.status, a.body);
      }
      if (route === 'POST /v1/refunds') {
        const a = accepted(await sim.refund({ paymentId: b.payment_id, amount: unwire(b.amount), collectionRef: b.collection_ref, reference: b.reference }, key)); return reply(res, a.status, a.body);
      }
      if (route === 'GET /v1/transfers/status') {
        const s = await sim.status({ idempotencyKey: url.searchParams.get('idempotency_key') ?? '', ...(url.searchParams.get('external_ref') ? { externalRef: url.searchParams.get('external_ref')! } : {}) });
        if (s.kind === 'not_found') return reply(res, 404, { state: 'not_found' });
        if (s.kind === 'pending') return reply(res, 200, { state: 'pending' });
        if (s.kind === 'failed') return reply(res, 200, { state: 'failed', reason: s.reason });
        return reply(res, 200, { state: 'succeeded', amount: wire(s.amount), external_ref: s.externalRef, ...(s.debited ? { debited: wire(s.debited) } : {}) });
      }
      if (route === 'GET /v1/statement') {
        const lines = await sim.statement(new Date(url.searchParams.get('from') ?? 0), new Date(url.searchParams.get('to') ?? Date.now()));
        return reply(res, 200, { lines: lines.map((l) => ({ external_ref: l.externalRef, idempotency_key: l.idempotencyKey, direction: l.direction, amount: wire(l.amount), occurred_at: l.occurredAt.toISOString(), description: l.description })) });
      }
      if (route === 'GET /v1/stablecoin/quote') {
        const q = await sim.quote(url.searchParams.get('token') ?? ''); return reply(res, 200, { token: q.token, price: q.price, as_of: q.asOf.toISOString() });
      }
      if (route === 'POST /v1/transfers/cancel') return reply(res, 200, { result: await sim.cancel(String(b.idempotency_key ?? '')) });
      if (route === 'POST /v1/bids') {
        const r = await sim.requestBid({ auctionId: b.auction_id, amount: unwire(b.amount), debitCurrency: b.debit_currency, deadline: new Date(b.deadline) });
        return reply(res, 200, r.kind === 'bid' ? { kind: 'bid', debit: wire(r.debit), valid_until: r.validUntil.toISOString(), provider_ref: r.providerRef } : { kind: 'no_bid', reason: r.reason });
      }
      return reply(res, 404, { reason: 'no such route' });
    } catch (e) {
      if (e instanceof SimulatedTimeout) { req.socket.destroy(); return; }    // the connection dies: the caller cannot know whether the partner acted
      return reply(res, 400, { reason: e instanceof Error ? e.message : 'bad request' });
    }
  });
  await new Promise<void>((r) => server.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  return { url: `http://${opts.host && opts.host !== '0.0.0.0' ? opts.host : '127.0.0.1'}:${port}`, hits, failNext: (s) => { failStatus = s; }, corruptNextSignature: () => { corrupt = true; }, delayNext: (ms) => { delay = ms; },
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}
