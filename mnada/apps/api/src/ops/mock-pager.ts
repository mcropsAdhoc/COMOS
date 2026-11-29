import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer, type Server } from 'node:http';

export interface ReceivedAlert { at: string; verified: boolean; body: Record<string, unknown> }
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

/**
 * A MOCK pager. It receives the alert webhooks the worker sends (`ALERT_WEBHOOK_URL`), checks the signature, and shows them on a page. It wakes
 * nobody. It exists so alerts can be seen end to end before a real destination (a pager or chat bridge) has been chosen.
 */
export async function startMockPager(secret: string, opts: { port?: number; host?: string } = {}): Promise<{ url: string; alerts: ReceivedAlert[]; close(): Promise<void> }> {
  const alerts: ReceivedAlert[] = [];
  const server: Server = createServer((req, res) => {
    if (req.method === 'POST') {
      const c: Buffer[] = []; req.on('data', (d: Buffer) => c.push(d)); req.on('end', () => {
        const raw = Buffer.concat(c); const given = Buffer.from(String(req.headers['x-mnada-signature'] ?? ''), 'hex'); const want = createHmac('sha256', secret).update(raw).digest();
        const ok = given.length === want.length && timingSafeEqual(given, want);
        let body: Record<string, unknown> = {}; try { body = JSON.parse(raw.toString()) as Record<string, unknown>; } catch { /* not JSON */ }
        alerts.unshift({ at: new Date().toISOString(), verified: ok, body }); alerts.length = Math.min(alerts.length, 200);
        res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ received: ok }));
      }); return;
    }
    if (req.url === '/alerts') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(alerts)); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="5"><title>Mock pager</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:860px;margin:24px auto;padding:0 16px;color:#14262b}.b{background:#fbecc8;border:1px solid #9a6200;color:#7a4e00;padding:.4rem .7rem;border-radius:6px;font-weight:600}td,th{padding:6px 8px;border-bottom:1px solid #d3dee0;text-align:left;font-size:14px;vertical-align:top}table{border-collapse:collapse;width:100%}.c{color:#b3261e;font-weight:700}.w{color:#9a6200;font-weight:700}</style>
<h1>Mock pager</h1><p class="b">MOCK: this wakes nobody. It shows the alerts Mnada would send to a pager.</p>
${alerts.length ? `<table><tr><th>Time</th><th>What</th><th>Alert</th><th>Runbook</th></tr>${alerts.map((a) => `<tr><td>${esc(a.at.slice(11, 19))}</td><td class="${a.body.severity === 'critical' ? 'c' : 'w'}">${esc(String(a.body.kind ?? ''))} ${esc(String(a.body.severity ?? ''))}${a.verified ? '' : ' (BAD SIGNATURE)'}</td><td>${esc(String(a.body.title ?? ''))}</td><td><code>${esc(String(a.body.runbook ?? ''))}</code></td></tr>`).join('')}</table>` : '<p>No alerts received.</p>'}`);
  });
  await new Promise<void>((r) => server.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, alerts, close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}

if (process.argv[1]?.endsWith('mock-pager.ts') || process.argv[1]?.endsWith('mock-pager.js')) {
  const secret = process.env.ALERT_WEBHOOK_SECRET; if (!secret || secret.length < 16) throw new Error('ALERT_WEBHOOK_SECRET (16+ characters) is required');
  const p = await startMockPager(secret, { port: Number(process.env.MOCK_PAGER_PORT ?? 4200), host: process.env.MOCK_PAGER_HOST ?? '127.0.0.1' });
  console.log(`mock pager at ${p.url}/ (point ALERT_WEBHOOK_URL at it)`);
}
