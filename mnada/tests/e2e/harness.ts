import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createRemoteJWKSet } from 'jose';
import type { FastifyInstance } from 'fastify';
import { money } from '@mnada/shared';
import { FxRateSimulator, ScreeningSimulator, type SimulatedPartner, SimulatedRegistry } from '@mnada/simulators';
import { buildApp } from '../../apps/api/src/app.js';
import { buildDevIdp } from '../../apps/api/src/dev-idp.js';
import { processBatch } from '../../apps/api/src/outbox.js';
import { advance, handleWebhook, sweep, type SettlementDeps } from '../../apps/api/src/settlement.js';
import { LocalKeyProvider } from '../../apps/api/src/crypto.js';
import { createTestDb } from '../../apps/api/src/test-db.js';
import { seedOnce } from '../../apps/api/src/test-fixtures.js';
import { randomBytes } from 'node:crypto';

const WEB_DIR = fileURLToPath(new URL('../../apps/web', import.meta.url));
// Run Next's own entry point with this Node, not through npx: stopping a wrapper would leave the real server running on the port.
const NEXT_BIN = fileURLToPath(new URL('../../node_modules/next/dist/bin/next', import.meta.url));
export const WEB_PORT = Number(process.env.E2E_WEB_PORT ?? 3991);
export const MFA = '000000';

const freePort = () => new Promise<number>((res, rej) => { const s = createServer(); s.listen(0, () => { const p = (s.address() as { port: number }).port; s.close(() => res(p)); }); s.on('error', rej); });

export interface E2E {
  webUrl: string; apiUrl: string; idpUrl: string;
  db: Awaited<ReturnType<typeof createTestDb>>['pool'];
  ug: SimulatedPartner; ke: SimulatedPartner; d: SettlementDeps; fx: FxRateSimulator;
  /** Plays the buyer: pays a payment's collection at the Uganda partner, and the partner's webhook reaches the API over HTTP. */
  buyerPays(paymentId: string): Promise<void>;
  /** The destination partner completes everything it was asked to pay out, and its webhooks arrive over HTTP. */
  settlePartners(): Promise<void>;
  stop(): Promise<void>;
}

/** Everything the portal needs, for real: identity provider, API, partner simulators, a worker-like engine, and the built Next.js server. */
export async function startE2E(): Promise<E2E> {
  if (!process.env.TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL is required for the browser tests');
  const { pool: db, drop } = await createTestDb(); await seedOnce(db);
  const keys = new LocalKeyProvider(randomBytes(32).toString('base64'), 'e2e');

  const idpPort = await freePort(); const apiPort = await freePort();
  const idpUrl = `http://localhost:${idpPort}`; const apiUrl = `http://localhost:${apiPort}`; const webUrl = `http://localhost:${WEB_PORT}`;
  const idp = await buildDevIdp({ mode: 'simulator', issuer: idpUrl, audience: 'mnada-api', clientId: 'mnada-web', redirectUris: [`${webUrl}/auth/callback`], mfaCode: MFA });
  await idp.app.listen({ port: idpPort, host: '127.0.0.1' });

  const reg = new SimulatedRegistry(); const ug = reg.get('sim-bank-ug'); const ke = reg.get('sim-bank-ke'); const fx = new FxRateSimulator();
  const d: SettlementDeps = { db, adapters: reg, fx, screening: new ScreeningSimulator(), fieldKeys: keys };
  const app: FastifyInstance = buildApp({ config: { MNADA_MODE: 'simulator', OIDC_ISSUER: idpUrl, OIDC_AUDIENCE: 'mnada-api', LOG_LEVEL: 'silent' }, db, keys: createRemoteJWKSet(new URL(`${idpUrl}/jwks`)), fieldKeys: keys, settlement: d });
  await app.listen({ port: apiPort, host: '127.0.0.1' });

  // The worker, in this process: each state change drives the payment's next system step; sweeps handle polls and timers.
  let running = true; let lastSweep = 0; let sweepsPaused = false;
  const engine = (async () => {
    while (running) {
      try {
        await processBatch(db, { 'payment.state_changed': async (m) => { await advance(d, String(m.payload.paymentId)); } });
        if (!sweepsPaused && Date.now() - lastSweep > 1000) { await sweep(d); lastSweep = Date.now(); }
      } catch { /* the next pass tries again */ }
      await new Promise((r) => setTimeout(r, 150));
    }
  })();

  const env = { ...process.env, APP_URL: webUrl, API_URL: apiUrl, OIDC_ISSUER_PUBLIC: idpUrl, OIDC_ISSUER_INTERNAL: idpUrl, OIDC_CLIENT_ID: 'mnada-web', MNADA_MODE: 'simulator' };
  if (process.env.E2E_SKIP_BUILD !== '1') {
    const b = spawnSync(process.execPath, [NEXT_BIN, 'build'], { cwd: WEB_DIR, env, encoding: 'utf8' });
    if (b.status !== 0) throw new Error(`next build failed:\n${b.stdout}\n${b.stderr}`);
  }
  if (await fetch(webUrl).then(() => true, () => false)) throw new Error(`port ${WEB_PORT} is already in use: stop the other portal first (or set E2E_WEB_PORT)`);
  const web: ChildProcess = spawn(process.execPath, [NEXT_BIN, 'start', '-p', String(WEB_PORT)], { cwd: WEB_DIR, env, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) { try { if ((await fetch(webUrl)).status < 500) break; } catch { /* not up yet */ } await new Promise((r) => setTimeout(r, 300)); }

  const post = async (sim: SimulatedPartner) => {
    for (const wh of sim.drainWebhooks()) {
      const r = await fetch(`${apiUrl}/v1/webhooks/${sim.adapterKey}`, { method: 'POST', headers: { ...wh.headers, 'content-type': 'application/json' }, body: Buffer.from(wh.body) });
      if (!r.ok) throw new Error(`webhook refused: ${r.status}`);
    }
  };
  const pauseSweeps = (on: boolean) => { sweepsPaused = on; };
  return {
    pauseSweeps,
    webUrl, apiUrl, idpUrl, db, ug, ke, d, fx,
    async buyerPays(paymentId) {
      const p = (await db.query<{ amount: string; currency: string }>('SELECT amount::text, currency FROM payment WHERE id=$1', [paymentId])).rows[0]!;
      ug.buyerPays(ug.refFor(`collection:${paymentId}`)!, money(BigInt(p.amount), p.currency.trim() as 'UGX')); await post(ug);
    },
    async settlePartners() { ug.settleAll(); ke.settleAll(); await post(ug); await post(ke); },
    async stop() {
      running = false; await engine; web.kill('SIGTERM');
      await app.close(); await idp.app.close(); await drop(); void handleWebhook;
    },
  };
}
