import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';
import { KeyRing, decryptJson, encryptJson } from './crypto.js';
import { keyRingFromKms, newWrappedKey, SimulatedKms } from './kms.js';
import { WebhookNotifier } from './notifier.js';
import { HttpRegistry, parseEndpoints } from './partner-registry.js';
import { startMockPager } from './ops/mock-pager.js';
import { buildBackends } from './runtime.js';

const base = { DATABASE_URL: 'postgres://x', OIDC_ISSUER: 'https://idp.example.test', OIDC_AUDIENCE: 'a', OIDC_JWKS_URI: 'https://idp.example.test/jwks' };

describe('the mock key service', () => {
  it('wraps and unwraps a key, bound to its context: it opens only for the key id it was made for', async () => {
    const kms = new SimulatedKms(); const plain = randomBytes(32); const w = await kms.wrap(plain, 'field-key:k1');
    expect((await kms.unwrap(w, 'field-key:k1')).equals(plain)).toBe(true);
    await expect(kms.unwrap(w, 'field-key:k2')).rejects.toThrow(/refused to unwrap/);
    await expect(new SimulatedKms('another-master-secret').unwrap(w, 'field-key:k1')).rejects.toThrow(/refused/);
    expect(w).not.toContain(plain.toString('base64'));                        // the wrapped form never contains the key
  });
  it('builds a key ring from wrapped keys, reads old data after a rotation, and fails closed when access is withdrawn', async () => {
    const kms = new SimulatedKms(); const k1 = await newWrappedKey(kms, 'k1'); const k2 = await newWrappedKey(kms, 'k2');
    const ring1 = await keyRingFromKms(kms, 'k1', k1); const blob = encryptJson(ring1, { a: 1 }, 'row:1');
    const ring2 = await keyRingFromKms(kms, 'k2', `${k2},${k1}`);              // rotated: k2 current, k1 kept until data has moved
    expect(ring2.keyId).toBe('k2'); expect(decryptJson(ring2, 'k1', blob, 'row:1')).toEqual({ a: 1 });
    await expect(keyRingFromKms(kms, 'k3', k1)).rejects.toThrow(/not in FIELD_ENCRYPTION_WRAPPED_KEYS/);
    await expect(keyRingFromKms(kms, 'k1', 'garbage')).rejects.toThrow(/id:wrapped/);
    kms.deny(); await expect(keyRingFromKms(kms, 'k1', k1)).rejects.toThrow(/unavailable or access was revoked/);   // no service, no keys, no start
  });
  it('is selected by configuration, only needs wrapped keys, and the local key is not required with it', async () => {
    const kms = new SimulatedKms('seed-for-this-test'); const wrapped = await newWrappedKey(kms, 'k1');
    const cfg = loadConfig({ ...base, FIELD_ENCRYPTION_KMS: 'simulator', KMS_SIMULATOR_MASTER_KEY: 'seed-for-this-test', FIELD_ENCRYPTION_KEY_ID: 'k1', FIELD_ENCRYPTION_WRAPPED_KEYS: wrapped } as never);
    const b = await buildBackends(cfg, {}); expect(b.describe[0]).toMatch(/MOCK key service/); expect(b.fieldKeys.keyId).toBe('k1');
    expect(() => loadConfig({ ...base, FIELD_ENCRYPTION_KMS: 'simulator' } as never)).toThrow(/WRAPPED_KEYS/);
    expect(() => loadConfig({ ...base } as never)).toThrow(/FIELD_ENCRYPTION_KEY is required/);
    expect(() => loadConfig({ ...base, FIELD_ENCRYPTION_KMS: 'real' } as never)).toThrow(/invalid configuration/);          // there is no real one
    expect(() => loadConfig({ ...base, FIELD_ENCRYPTION_KEY: randomBytes(32).toString('base64'), MNADA_MODE: 'live' } as never)).toThrow(/invalid configuration/);   // R8 still holds
  });
  it('a key ring from the local key still works (the default path is unchanged)', async () => {
    const k = randomBytes(32).toString('base64'); const b = await buildBackends(loadConfig({ ...base, FIELD_ENCRYPTION_KEY: k } as never), {});
    expect(b.fieldKeys).toBeInstanceOf(KeyRing); expect(b.describe[0]).toMatch(/local key/);
  });
});

describe('the partner registry over the wire protocol', () => {
  const env = { SECRET_UG: 'a-long-secret-for-ug-only', SECRET_KE: 'short' };
  const json = (over: object = {}) => JSON.stringify({ 'sim-bank-ug': { url: 'https://ug.partner.example', secretEnv: 'SECRET_UG', currencies: ['UGX'], ...over } });
  it('builds adapters from settings, with secrets read by NAME from the environment, and never mentions a secret value in an error', () => {
    const cfgs = parseEndpoints(json(), env); expect(cfgs['sim-bank-ug']).toMatchObject({ baseUrl: 'https://ug.partner.example', currencies: ['UGX'] });
    const reg = new HttpRegistry(cfgs); expect(reg.payout('sim-bank-ug').capabilities().currencies).toEqual(['UGX']); expect(reg.keys()).toEqual(['sim-bank-ug']);
    expect(() => reg.payout('unknown')).toThrow(/no endpoint is configured for partner unknown/);                     // never a silent fallback
    expect(() => parseEndpoints(JSON.stringify({ k: { url: 'https://x.example', secretEnv: 'SECRET_KE', currencies: ['KES'] } }), env)).toThrow(/SECRET_KE.*shorter than 16/);
    try { parseEndpoints(JSON.stringify({ k: { url: 'https://x.example', secretEnv: 'SECRET_KE', currencies: ['KES'] } }), env); } catch (e) { expect(String(e)).not.toContain('short\''); }
    expect(() => parseEndpoints('not json', env)).toThrow(/not valid JSON/); expect(() => parseEndpoints(json({ url: 'nope' }), env)).toThrow(/PARTNER_ENDPOINTS/);
    expect(() => parseEndpoints(json({ secretEnv: 'lower' }), env)).toThrow(/secretEnv/); expect(() => parseEndpoints(json({ currencies: ['XXX'] }), env)).toThrow(/currencies/);
  });
  it('refuses plain http unless the host is named, and it needs the registry setting to be present', () => {
    expect(() => new HttpRegistry(parseEndpoints(json({ url: 'http://mock-partners:4101' }), env)).payout('sim-bank-ug')).toThrow(/https/);
    expect(() => new HttpRegistry(parseEndpoints(json({ url: 'http://mock-partners:4101' }), env, ['mock-partners'])).payout('sim-bank-ug')).not.toThrow();
    expect(() => loadConfig({ ...base, FIELD_ENCRYPTION_KEY: randomBytes(32).toString('base64'), PARTNER_REGISTRY: 'http' } as never)).toThrow(/PARTNER_ENDPOINTS/);
  });
});

describe('the mock pager', () => {
  it('receives the worker\'s signed alerts, shows them, and flags one with a bad signature', async () => {
    const secret = 'pager-secret-0123456789'; const pager = await startMockPager(secret);
    try {
      const n = new WebhookNotifier(pager.url, secret);
      await n.send({ kind: 'alert', severity: 'critical', key: 'payout_unknown', title: 'A payout has an unknown result', detail: {}, runbook: 'docs/runbooks/unknown-payout.md', at: new Date().toISOString() });
      expect(pager.alerts[0]).toMatchObject({ verified: true, body: { severity: 'critical', key: 'payout_unknown' } });
      const bad = await fetch(pager.url, { method: 'POST', headers: { 'x-mnada-signature': '00'.repeat(32) }, body: '{"kind":"alert"}' });
      expect(bad.status).toBe(401); expect(pager.alerts[0]!.verified).toBe(false);
      const html = await (await fetch(pager.url)).text(); expect(html).toContain('MOCK'); expect(html).toContain('unknown-payout.md'); expect(html).toContain('BAD SIGNATURE');
    } finally { await pager.close(); }
  });
});
