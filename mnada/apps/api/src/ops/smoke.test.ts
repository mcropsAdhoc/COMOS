import { generateKeyPair } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { createTestDb, TEST_DB_URL } from '../test-db.js';
import { testKeys } from '../test-fixtures.js';
import { smoke } from './smoke.js';

const config = { MNADA_MODE: 'simulator' as const, OIDC_ISSUER: 'https://idp.example.test', OIDC_AUDIENCE: 'mnada', LOG_LEVEL: 'silent' as const };
describe.skipIf(!TEST_DB_URL)('the deployment smoke test', () => {
  let app: ReturnType<typeof buildApp>; let base = ''; let drop: () => Promise<void>; const token = 'a-metrics-token-of-sufficient-length';
  beforeAll(async () => {
    const { publicKey } = await generateKeyPair('RS256'); const t = await createTestDb(); drop = t.drop;   // a real, migrated database: /metrics reads it
    app = buildApp({ config, db: t.pool, keys: publicKey, fieldKeys: testKeys(), metricsToken: token, hsts: true });
    base = await app.listen({ port: 0, host: '127.0.0.1' });
  });
  afterAll(async () => { await app.close(); await drop(); });

  it('passes against a correctly wired API, with and without the metrics token', async () => {
    const r = await smoke(base, { metricsToken: token, expectHsts: true });
    expect(r.filter((x) => !x.ok)).toEqual([]); expect(r.length).toBeGreaterThanOrEqual(9);
    expect((await smoke(base)).every((x) => x.ok)).toBe(true);
  });
  it('fails clearly when the database is down, when headers are missing, and when something unexpected answers', async () => {
    const down = buildApp({ config, db: { query: async () => { throw new Error('down'); }, connect: async () => { throw new Error('no'); } } as never, keys: (await generateKeyPair('RS256')).publicKey, fieldKeys: testKeys() });
    const url = await down.listen({ port: 0, host: '127.0.0.1' });
    expect((await smoke(url)).find((x) => x.name.includes('database'))).toMatchObject({ ok: false });
    await down.close();
    const open = (async (u: string | URL | Request) => new Response('{}', { status: 200, headers: String(u).includes('livez') ? {} : {} })) as typeof fetch;
    const r = await smoke(base, { fetch: open });
    expect(r.filter((x) => !x.ok).map((x) => x.name)).toEqual(expect.arrayContaining(['security headers are set', 'the API refuses an unauthenticated request with a JSON 401', 'metrics are closed without the token']));
  });
  it('reports an unreachable address as a failure, not a crash', async () => {
    const r = await smoke('http://127.0.0.1:1'); expect(r.every((x) => !x.ok)).toBe(true);
  });
});
