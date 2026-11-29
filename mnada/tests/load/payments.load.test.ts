import { writeFile } from 'node:fs/promises';
import { arch, cpus, platform, totalmem } from 'node:os';
import { type CryptoKey, SignJWT, generateKeyPair } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money } from '@mnada/shared';
import { buildApp } from '../../apps/api/src/app.js';
import { metrics } from '../../apps/api/src/metrics.js';
import { evaluateAlerts } from '../../apps/api/src/alerts.js';
import { runIntegrity } from '../../apps/api/src/integrity.js';
import { processBatch } from '../../apps/api/src/outbox.js';
import { advance, sweep } from '../../apps/api/src/settlement.js';
import { createFlowHarness } from '../../apps/api/src/test-flows.js';
import { makeWorld, type World } from '../../apps/api/src/test-fixtures.js';

const ORGS = Number(process.env.LOAD_ORGS ?? 20); const PAYMENTS = Number(process.env.LOAD_PAYMENTS ?? 300); const CONCURRENCY = Number(process.env.LOAD_CONCURRENCY ?? 25);
const config = { MNADA_MODE: 'simulator' as const, OIDC_ISSUER: 'https://idp.example.test', OIDC_AUDIENCE: 'mnada', LOG_LEVEL: (process.env.LOAD_LOG === '1' ? 'error' : 'silent') as 'error' | 'silent' };

const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]! : 0; };
const summary = (xs: number[]) => ({ n: xs.length, p50: Math.round(pct(xs, 50)), p95: Math.round(pct(xs, 95)), p99: Math.round(pct(xs, 99)), max: Math.round(Math.max(0, ...xs)) });

describe('load: many organisations paying at once, through the real HTTP API, the worker loop and the simulators', () => {
  let h: Awaited<ReturnType<typeof createFlowHarness>>; let url = ''; let priv: CryptoKey; let worlds: World[] = []; let running = true; let engine: Promise<void>; let stop: () => Promise<void>;
  const lat: Record<string, number[]> = {}; const errors: string[] = [];
  const tok = (sub: string, roles: string[], org: string) => new SignJWT({ roles, org, amr: ['pwd', 'mfa'] }).setProtectedHeader({ alg: 'RS256' }).setSubject(sub).setIssuer(config.OIDC_ISSUER).setAudience('mnada').setExpirationTime('30m').sign(priv);

  beforeAll(async () => {
    h = await createFlowHarness();
    const kp = (await generateKeyPair('RS256')) as { privateKey: CryptoKey; publicKey: CryptoKey }; priv = kp.privateKey;
    const app = buildApp({ config, db: h.db, keys: kp.publicKey, fieldKeys: h.w.keys, settlement: h.d, rateLimit: { perMinute: 1_000_000, anonPerMinute: 1_000_000 } });
    url = await app.listen({ port: 0, host: '127.0.0.1' });
    const pool = (await h.db.query("SELECT ledger_account_id FROM pool_account WHERE partner_ref='sim-bank-ke' AND currency='KES'")).rows[0].ledger_account_id as string;
    const { createAccount, postJournal } = await import('../../apps/api/src/ledger.js'); const { withTransaction } = await import('../../apps/api/src/db.js');
    const funding = await createAccount(h.db, 'partner_funding:load:KES', 'KES', 'payable');
    await withTransaction(h.db, (tx) => postJournal(tx, { idempotencyKey: 'seed-open:load:ke', description: 'simulated opening position', entries: [{ accountId: pool, currency: 'KES', amount: 10n ** 13n }, { accountId: funding, currency: 'KES', amount: -(10n ** 13n) }] }));
    worlds = [h.w]; for (let i = 1; i < ORGS; i++) worlds.push(await makeWorld(h.db, { keys: h.w.keys }));   // one key provider, as in a real deployment
    // the worker, as deployed: messages handled concurrently, a sweep every second
    let lastSweep = 0;
    engine = (async () => { while (running) { try { const r = await processBatch(h.db, { 'payment.state_changed': async (m) => { await advance(h.d, String(m.payload.paymentId)); } }, { concurrency: 8 }); if (Date.now() - lastSweep > 1000) { await sweep(h.d); lastSweep = Date.now(); } if (r.done + r.failed === 0) await new Promise((x) => setTimeout(x, 50)); } catch { /* next pass */ } } })();
    stop = async () => { running = false; await engine; await app.close(); };
  });
  afterAll(async () => { await stop?.(); h.restoreRates(); await h.drop(); });

  async function call(label: string, method: 'GET' | 'POST', path: string, token: string, body?: unknown, key?: string) {
    const t0 = performance.now();
    const r = await fetch(`${url}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    (lat[label] ??= []).push(performance.now() - t0);
    const json = await r.json().catch(() => ({}));
    if (!r.ok) errors.push(`${label} ${r.status} ${JSON.stringify(json).slice(0, 120)}`);
    return { status: r.status, json: json as Record<string, unknown> };
  }
  const until = async (fn: () => Promise<boolean>, ms = 90_000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return; await new Promise((r) => setTimeout(r, 100)); } const snap = await h.db.query("SELECT (SELECT json_agg(json_build_object('state', state, 'n', n)) FROM (SELECT state, count(*)::int AS n FROM payment GROUP BY state) x) AS payments, (SELECT json_agg(json_build_object('kind', kind, 'n', n)) FROM (SELECT kind, count(*)::int AS n FROM ops_exception GROUP BY kind) y) AS exceptions, (SELECT count(*)::int FROM outbox WHERE processed_at IS NULL AND dead_at IS NULL) AS outbox_pending, (SELECT count(*)::int FROM outbox WHERE dead_at IS NOT NULL) AS outbox_dead, (SELECT json_agg(last_error) FROM (SELECT DISTINCT last_error FROM outbox WHERE last_error IS NOT NULL LIMIT 3) z) AS errors");
    throw new Error(`timed out waiting: ${JSON.stringify(snap.rows[0])} api errors: ${JSON.stringify(errors.slice(0, 3))}`); };

  it('completes every payment exactly once under concurrency, with no errors and no double payment', async () => {
    const pending = Array.from({ length: PAYMENTS }, (_, i) => i); const e2e: number[] = []; const paidIds: string[] = [];
    const flow = async (i: number) => {
      const w = worlds[i % worlds.length]!; const maker = await tok(w.maker.userId, ['business_maker'], w.orgId); const approver = await tok(w.approver.userId, ['business_approver'], w.orgId);
      const amount = String(1_000_000 + (i % 50) * 100_000);
      const created = await call('create', 'POST', '/v1/payments', maker, { beneficiaryId: w.beneficiaryId, amount: { amount, currency: 'UGX' }, sourceCountry: 'UG', destinationCountry: 'KE', rail: 'local_netting' }, `load-c-${i}`);
      const id = created.json.id as string;
      const t0 = performance.now();
      await call('submit', 'POST', `/v1/payments/${id}/submit`, maker, undefined, `load-s-${i}`);
      await until(async () => (await call('poll', 'GET', `/v1/payments/${id}`, maker)).json.state === 'QUOTED');
      await call('approve', 'POST', `/v1/payments/${id}/approve`, approver, undefined, `load-a-${i}`);
      await until(async () => (await call('poll', 'GET', `/v1/payments/${id}`, maker)).json.state === 'AWAITING_FUNDS');
      h.ug.buyerPays(h.ug.refFor(`collection:${id}`)!, money(BigInt(amount), 'UGX'));
      for (const wh of h.ug.drainWebhooks()) await fetch(`${url}/v1/webhooks/sim-bank-ug`, { method: 'POST', headers: { ...wh.headers, 'content-type': 'application/json' }, body: Buffer.from(wh.body) });
      // the destination partner completes in bulk (below); a payment may pass through PAYOUT_INSTRUCTED between two polls, so wait for the end
      await until(async () => (await call('poll', 'GET', `/v1/payments/${id}`, maker)).json.state === 'PAID');
      e2e.push(performance.now() - t0); paidIds.push(id);
    };
    // the destination partner settles everything it has been asked to pay, continuously, as a real one would
    let settling = true; const settler = (async () => { while (settling) { h.ke.settleAll(); for (const wh of h.ke.drainWebhooks()) await fetch(`${url}/v1/webhooks/sim-bank-ke`, { method: 'POST', headers: { ...wh.headers, 'content-type': 'application/json' }, body: Buffer.from(wh.body) }).catch(() => undefined); await new Promise((r) => setTimeout(r, 200)); } })();
    const started = Date.now();
    const lanes = Array.from({ length: CONCURRENCY }, async () => { for (let i = pending.shift(); i !== undefined; i = pending.shift()) await flow(i); });
    await Promise.all(lanes);
    const wallMs = Date.now() - started; settling = false; await settler;

    // ---- nothing was lost, repeated, or left half-done
    expect(errors, errors.slice(0, 5).join('\n')).toEqual([]);
    expect(paidIds.length).toBe(PAYMENTS);
    const states = (await h.db.query("SELECT state, count(*)::int AS n FROM payment GROUP BY state")).rows;
    expect(states).toEqual([{ state: 'PAID', n: PAYMENTS }]);
    expect(h.ke.moved.payout).toBe(PAYMENTS);                                        // the partner paid out exactly once per payment
    expect(h.ug.moved.collection).toBe(PAYMENTS);
    expect((await h.db.query("SELECT count(*)::int AS n FROM ops_exception")).rows[0].n).toBe(0);
    const integrity = await runIntegrity(h.db);
    expect(integrity.checks.filter((c) => !c.ok)).toEqual([]);

    const result = {
      ranAt: new Date().toISOString(), what: 'simulated partners, one process, local Postgres: a regression guard and a bottleneck finder, NOT a capacity statement for production',
      machine: { cpus: cpus().length, model: cpus()[0]?.model, memGB: Math.round(totalmem() / 2 ** 30), platform: `${platform()} ${arch()}`, node: process.version },
      load: { organisations: ORGS, payments: PAYMENTS, concurrentCustomers: CONCURRENCY, wallSeconds: Math.round(wallMs / 100) / 10, paymentsPerSecond: Math.round((PAYMENTS / (wallMs / 1000)) * 10) / 10 },
      apiLatencyMs: Object.fromEntries(Object.entries(lat).map(([k, v]) => [k, summary(v)])),
      transactionsRetriedAfterDeadlock: (metrics.render().match(/mnada_db_transaction_retries_total\{reason="deadlock"\} (\d+)/)?.[1] ?? '0') + ' (each retried automatically and succeeded)',
      submitToPaidMs: summary(e2e), integrity: { ok: integrity.ok, checks: integrity.checks.length, ms: integrity.durationMs },
    };
    await writeFile(new URL('../../docs/load/last-run.json', import.meta.url), JSON.stringify(result, null, 2) + '\n');
    console.log(JSON.stringify(result, null, 2));
    // generous regression guards: they catch a change that makes things an order of magnitude worse, and say nothing about production capacity
    expect(summary(lat.create!).p95).toBeLessThan(1500); expect(summary(lat.approve!).p95).toBeLessThan(1500); expect(summary(e2e).p95).toBeLessThan(60_000);
    await h.db.query("INSERT INTO drill_run (kind, ok, details) VALUES ('load_test', true, $1)", [JSON.stringify(result.load)]);
  });

  it('the same request sent fifty times at once creates one payment and replays the answer', async () => {
    const w = worlds[0]!; const maker = await tok(w.maker.userId, ['business_maker'], w.orgId);
    const before = (await h.db.query('SELECT count(*)::int AS n FROM payment')).rows[0].n as number;
    const body = { beneficiaryId: w.beneficiaryId, amount: { amount: '1234567', currency: 'UGX' }, sourceCountry: 'UG', destinationCountry: 'KE', rail: 'local_netting' };
    const rs = await Promise.all(Array.from({ length: 50 }, () => call('dup-create', 'POST', '/v1/payments', maker, body, 'storm-1')));
    expect(new Set(rs.map((r) => r.json.id)).size).toBe(1);
    expect(rs.filter((r) => r.status === 201)).toHaveLength(1); expect(rs.filter((r) => r.status === 200)).toHaveLength(49);
    expect((await h.db.query('SELECT count(*)::int AS n FROM payment')).rows[0].n).toBe(before + 1);
    errors.length = 0;
  });

  it('the same partner webhook delivered a hundred times at once is applied once', async () => {
    const w = worlds[1]!; const maker = await tok(w.maker.userId, ['business_maker'], w.orgId); const approver = await tok(w.approver.userId, ['business_approver'], w.orgId);
    const c = await call('storm-create', 'POST', '/v1/payments', maker, { beneficiaryId: w.beneficiaryId, amount: { amount: '2000000', currency: 'UGX' }, sourceCountry: 'UG', destinationCountry: 'KE', rail: 'local_netting' }, 'storm-2');
    const id = c.json.id as string;
    await call('storm-submit', 'POST', `/v1/payments/${id}/submit`, maker, undefined, 'storm-3');
    await until(async () => (await call('poll', 'GET', `/v1/payments/${id}`, maker)).json.state === 'QUOTED');
    await call('storm-approve', 'POST', `/v1/payments/${id}/approve`, approver, undefined, 'storm-4');
    await until(async () => (await call('poll', 'GET', `/v1/payments/${id}`, maker)).json.state === 'AWAITING_FUNDS');
    h.ug.buyerPays(h.ug.refFor(`collection:${id}`)!, money(2_000_000n, 'UGX'));
    const [wh] = h.ug.drainWebhooks();
    const out = await Promise.all(Array.from({ length: 100 }, () => fetch(`${url}/v1/webhooks/sim-bank-ug`, { method: 'POST', headers: { ...wh!.headers, 'content-type': 'application/json' }, body: Buffer.from(wh!.body) }).then((r) => r.json() as Promise<{ status: string }>)));
    expect(out.filter((o) => o.status === 'applied').length).toBeLessThanOrEqual(1);
    expect(out.every((o) => ['applied', 'duplicate'].includes(o.status))).toBe(true);
    const receipts = (await h.db.query("SELECT count(*)::int AS n FROM journal WHERE payment_id = $1 AND idempotency_key LIKE 'receipt:%'", [id])).rows[0].n;
    expect(receipts).toBe(1);
    expect((await runIntegrity(h.db)).ok).toBe(true);
    expect((await evaluateAlerts(h.db)).filter((a) => a.severity === 'critical').map((a) => a.key)).not.toContain('exceptions_money_or_records');
  });
});
