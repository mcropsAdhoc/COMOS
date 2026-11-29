import type { IncomingMessage, ServerResponse } from 'node:http';
import { decimalsOf, type Money } from '@mnada/shared';
import { type FakePartnerServer, startFakePartnerServer } from './http-server.js';
import { SimulatedPartner } from './partner.js';

export interface MockHostOptions {
  adapterKey: string; displayName?: string; secret: string; host?: string; port?: number;
  /** Where this partner reports events (the API's base URL). Omitted: events are kept and can be read with drainWebhooks. */
  apiUrl?: string;
  /** Transfers are completed this many seconds after they are accepted (default 3). 0 turns automatic completion off. */
  autoSettleSeconds?: number;
  stablecoinToken?: string; liquidityMarginBps?: number;
  /** Rates this mock converts at when it executes a residual: [from, to, rate] */
  rates?: Array<[Parameters<SimulatedPartner['setSettlementRate']>[0], Parameters<SimulatedPartner['setSettlementRate']>[1], string]>;
  log?: (line: string) => void;
}
export interface MockHost { /** Tells the host where to push events once the API's address is known. */ setApiUrl(url: string): void; url: string; sim: SimulatedPartner; server: FakePartnerServer; flush(): Promise<number>; close(): Promise<void> }

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const money = (m: Money) => { const d = decimalsOf(m.currency); const w = (m.amount / 10n ** BigInt(d)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ','); return `${w}${d ? '.' + (m.amount % 10n ** BigInt(d)).toString().padStart(d, '0') : ''} ${m.currency}`; };

/**
 * A MOCK partner you can run and click: the reference wire protocol on one side, a pretend bank screen on the other (/_mock/), and signed event
 * pushes to the API. It stands in for a partner that has not been confirmed. It proves how Mnada behaves toward a partner that follows the protocol; it
 * says nothing about any real partner's API, speed or failures.
 */
export async function startMockPartnerHost(o: MockHostOptions): Promise<MockHost> {
  const sim = new SimulatedPartner(o.adapterKey, o.secret);
  if (o.stablecoinToken) sim.enableStablecoin(o.stablecoinToken);
  if (o.liquidityMarginBps !== undefined) sim.enableLiquidity(o.liquidityMarginBps);
  for (const [a, b, r] of o.rates ?? [['UGX', 'KES', '0.04'], ['KES', 'UGX', '25']]) sim.setSettlementRate(a, b, r);
  const log = o.log ?? (() => undefined); const name = o.displayName ?? o.adapterKey;
  const history: string[] = []; const queue: Array<{ headers: Record<string, string>; body: Uint8Array }> = [];
  const seen = new Map<string, number>(); let apiUrl = o.apiUrl;

  const flush = async (): Promise<number> => {
    for (const w of sim.drainWebhooks()) queue.push(w);
    if (!apiUrl) return 0;
    let sent = 0;
    while (queue.length) {
      const w = queue[0]!;
      try {
        const r = await fetch(`${apiUrl}/v1/webhooks/${o.adapterKey}`, { method: 'POST', headers: { ...w.headers, 'content-type': 'application/json' }, body: Buffer.from(w.body), signal: AbortSignal.timeout(5000) });
        const j = JSON.parse(Buffer.from(w.body).toString()) as { type: string; externalRef: string };
        history.unshift(`${new Date().toISOString().slice(11, 19)} sent ${j.type} for ${j.externalRef}: API answered ${r.status}`); history.length = Math.min(history.length, 30);
        log(`[${o.adapterKey}] webhook ${j.type} ${j.externalRef} -> ${r.status}`);
        if (r.status >= 500) break;          // keep it and try again next tick
        queue.shift(); sent++;
      } catch { log(`[${o.adapterKey}] the API is not reachable; will retry`); break; }
    }
    return sent;
  };

  const page = (): string => {
    const cols = sim.pendingCollections();
    return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(name)} (mock)</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:760px;margin:24px auto;padding:0 16px;color:#14262b}.b{background:#fbecc8;border:1px solid #9a6200;color:#7a4e00;padding:.4rem .7rem;border-radius:6px;font-weight:600}table{border-collapse:collapse;width:100%}td,th{padding:6px 8px;border-bottom:1px solid #d3dee0;text-align:left;font-size:14px}button{font:inherit;padding:.4rem .8rem;border-radius:6px;border:1px solid #0b6e66;background:#0b6e66;color:#fff;cursor:pointer}code{font-size:13px}.m{color:#587076}</style>
<h1>${esc(name)}</h1><p class="b">MOCK partner: pretend money, nothing real. It stands in for a partner that has not been confirmed.</p>
<h2>Waiting for a buyer to pay</h2>${cols.length ? `<table><tr><th>Reference</th><th>Amount due</th><th></th></tr>${cols.map((c) => `<tr><td><code>${esc(c.externalRef)}</code></td><td>${esc(money(c.amount))}</td><td><form method="post" action="/_mock/buyer-pays"><input type="hidden" name="ref" value="${esc(c.externalRef)}"><input type="hidden" name="amount" value="${c.amount.amount}"><input type="hidden" name="currency" value="${c.amount.currency}"><button>Simulate payment</button></form></td></tr>`).join('')}</table>` : '<p class="m">No collections are waiting. Create a payment in the portal, approve it, and it appears here.</p>'}
<h2>Transfers</h2><p>${sim.pendingTransfers()} waiting to complete${o.autoSettleSeconds === 0 ? '' : ` (completed automatically ${o.autoSettleSeconds ?? 3} seconds after they are accepted)`}.</p>
<form method="post" action="/_mock/settle"><button>Complete them now</button></form>
<h2>Events sent to Mnada</h2>${history.length ? `<ul>${history.map((h) => `<li><code>${esc(h)}</code></li>`).join('')}</ul>` : '<p class="m">None yet.</p>'}<p class="m">Refreshes when you reload.</p>`;
  };

  const extra = async (req: IncomingMessage, res: ServerResponse, url: URL, body: Buffer): Promise<boolean> => {
    if (!url.pathname.startsWith('/_mock')) return false;
    const redirect = () => { res.writeHead(303, { location: '/_mock/' }); res.end(); };
    if (req.method === 'GET' && (url.pathname === '/_mock' || url.pathname === '/_mock/')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(page()); return true; }
    if (req.method === 'GET' && url.pathname === '/_mock/state') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ collections: sim.pendingCollections().map((c) => ({ ref: c.externalRef, amount: c.amount.amount.toString(), currency: c.amount.currency })), pendingTransfers: sim.pendingTransfers(), history })); return true; }
    if (req.method === 'POST' && url.pathname === '/_mock/buyer-pays') {
      const f = new URLSearchParams(body.toString()); const ref = f.get('ref') ?? ''; const found = sim.pendingCollections().find((c) => c.externalRef === ref);
      if (!found) { res.writeHead(404); res.end('no such collection'); return true; }
      const amt = /^\d+$/.test(f.get('amount') ?? '') ? BigInt(f.get('amount')!) : found.amount.amount;
      sim.buyerPays(ref, { amount: amt, currency: found.amount.currency }); log(`[${o.adapterKey}] buyer paid ${ref}`); void flush(); redirect(); return true;
    }
    if (req.method === 'POST' && url.pathname === '/_mock/settle') { sim.settleAll(); void flush(); redirect(); return true; }
    return false;
  };

  const server = await startFakePartnerServer(sim, o.secret, { host: o.host ?? '127.0.0.1', ...(o.port !== undefined ? { port: o.port } : {}), extra });
  const secs = o.autoSettleSeconds ?? 3;
  const timer = setInterval(() => {
    if (secs > 0 && sim.pendingTransfers() > 0) {
      const first = seen.get('t') ?? Date.now(); seen.set('t', first);
      if (Date.now() - first >= secs * 1000) { sim.settleAll(); seen.delete('t'); }
    } else seen.delete('t');
    void flush();
  }, 1000); timer.unref();
  log(`[${o.adapterKey}] mock partner listening at ${server.url}/_mock/`);
  return { setApiUrl: (u) => { apiUrl = u; }, url: server.url, sim, server, flush, close: async () => { clearInterval(timer); await server.close(); } };
}
