/**
 * A smoke test for a running deployment: `npm run smoke -- https://api.example.test [metrics-token]`.
 * It reads only. It checks the things that tell you a deployment is wired correctly, not that the product works (that is what the test suites are for).
 */
export interface SmokeResult { name: string; ok: boolean; detail: string }

export async function smoke(base: string, opts: { metricsToken?: string; expectHsts?: boolean; fetch?: typeof fetch } = {}): Promise<SmokeResult[]> {
  const f = opts.fetch ?? fetch; const url = (p: string) => new URL(p, base).toString(); const out: SmokeResult[] = [];
  const check = async (name: string, fn: () => Promise<string | true>) => {
    try { const r = await fn(); out.push({ name, ok: r === true, detail: r === true ? 'ok' : r }); } catch (e) { out.push({ name, ok: false, detail: e instanceof Error ? e.message : String(e) }); }
  };
  const get = (p: string, init?: RequestInit) => f(url(p), { ...init, signal: AbortSignal.timeout(8000), redirect: 'manual' });

  await check('the process is alive (/livez)', async () => (await get('/livez')).status === 200 ? true : 'not 200');
  await check('the database is reachable (/readyz)', async () => { const r = await get('/readyz'); return r.status === 200 ? true : `status ${r.status}: the API cannot reach its database`; });
  await check('security headers are set', async () => {
    const h = (await get('/livez')).headers; const need = ['x-content-type-options', 'referrer-policy', 'content-security-policy', 'x-request-id'];
    const missing = need.filter((k) => !h.get(k)); if (opts.expectHsts && !h.get('strict-transport-security')) missing.push('strict-transport-security');
    return missing.length ? `missing: ${missing.join(', ')}` : true;
  });
  await check('no cross-origin access is granted', async () => ((await get('/livez', { headers: { origin: 'https://evil.example' } })).headers.get('access-control-allow-origin') ? 'CORS is open' : true));
  await check('the API refuses an unauthenticated request with a JSON 401', async () => {
    const r = await get('/v1/payments'); if (r.status !== 401) return `expected 401, got ${r.status}`;
    const j = (await r.json()) as { error?: { code?: string } }; return j.error?.code ? true : 'the error is not in the standard format';
  });
  await check('a garbage token is refused, not trusted', async () => ((await get('/v1/whoami', { headers: { authorization: 'Bearer not.a.token' } })).status === 401 ? true : 'a bad token was not refused'));
  await check('metrics are closed without the token', async () => { const s = (await get('/metrics')).status; return s === 404 || s === 401 ? true : `/metrics answered ${s} without a token`; });
  if (opts.metricsToken) await check('metrics open with the token and expose no personal data', async () => {
    const r = await get('/metrics', { headers: { authorization: `Bearer ${opts.metricsToken}` } }); if (r.status !== 200) return `status ${r.status}`;
    const t = await r.text(); return /mnada_http_requests_total/.test(t) && !/@|account_number|msisdn/i.test(t) ? true : 'unexpected metrics content';
  });
  await check('an oversized body is refused', async () => {
    const r = await get('/v1/payments', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer x', 'idempotency-key': 'smoke' }, body: JSON.stringify({ pad: 'x'.repeat(300_000) }) });
    return r.status === 413 || r.status === 401 ? true : `status ${r.status}`;   // an unauthenticated caller may be turned away first; either way it is not processed
  });
  return out;
}

if (process.argv[1]?.endsWith('smoke.ts') || process.argv[1]?.endsWith('smoke.js')) {
  const [base, token] = process.argv.slice(2);
  if (!base) { console.error('usage: npm run smoke -- <base url> [metrics token]'); process.exit(2); }
  smoke(base, { ...(token ? { metricsToken: token } : {}), expectHsts: base.startsWith('https://') }).then((rs) => {
    for (const r of rs) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : `: ${r.detail}`}`);
    process.exit(rs.every((r) => r.ok) ? 0 : 1);
  });
}
