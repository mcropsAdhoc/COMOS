import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

const base = {
  DATABASE_URL: 'postgres://x', OIDC_ISSUER: 'https://idp.example.test', OIDC_AUDIENCE: 'mnada',
  OIDC_JWKS_URI: 'https://idp.example.test/jwks',
};

describe('config (R8)', () => {
  it('defaults to simulator mode', () => {
    expect(loadConfig(base).MNADA_MODE).toBe('simulator');
  });
  it('accepts testnet', () => {
    expect(loadConfig({ ...base, MNADA_MODE: 'testnet' }).MNADA_MODE).toBe('testnet');
  });
  it.each(['live', 'production', 'prod', ''])('refuses mode %j', (mode) => {
    expect(() => loadConfig({ ...base, MNADA_MODE: mode })).toThrow(/invalid configuration/);
  });
  it('requires auth settings', () => {
    expect(() => loadConfig({ DATABASE_URL: 'x' })).toThrow(/OIDC/);
  });
});
