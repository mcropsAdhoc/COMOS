import { type CryptoKey, SignJWT, generateKeyPair } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { AuthError, verifyBearer } from './auth.js';

const opts = { issuer: 'https://idp.example.test', audience: 'mnada' };
let priv: CryptoKey; let pub: CryptoKey; let otherPriv: CryptoKey;

beforeAll(async () => {
  ({ privateKey: priv, publicKey: pub } = (await generateKeyPair('RS256')) as { privateKey: CryptoKey; publicKey: CryptoKey });
  ({ privateKey: otherPriv } = (await generateKeyPair('RS256')) as { privateKey: CryptoKey; publicKey: CryptoKey });
});

const sign = (claims: Record<string, unknown>, key = priv, o = opts) =>
  new SignJWT(claims).setProtectedHeader({ alg: 'RS256' }).setSubject('u1').setIssuer(o.issuer)
    .setAudience(o.audience).setExpirationTime('5m').sign(key);

describe('verifyBearer', () => {
  it('accepts a valid token and keeps non-privileged roles without MFA', async () => {
    const p = await verifyBearer(await sign({ roles: ['business_maker'], org: 'o1' }), pub, opts);
    expect(p).toMatchObject({ userId: 'u1', organisationId: 'o1', roles: ['business_maker'], mfa: false });
  });
  it('drops privileged roles when MFA is absent', async () => {
    const p = await verifyBearer(await sign({ roles: ['administrator', 'business_maker'] }), pub, opts);
    expect(p.roles).toEqual(['business_maker']);
  });
  it('keeps privileged roles when amr includes mfa', async () => {
    const p = await verifyBearer(await sign({ roles: ['compliance_officer'], amr: ['pwd', 'mfa'] }), pub, opts);
    expect(p.roles).toEqual(['compliance_officer']);
  });
  it('ignores unknown roles', async () => {
    const p = await verifyBearer(await sign({ roles: ['root'] }), pub, opts);
    expect(p.roles).toEqual([]);
  });
  it('rejects wrong signature, issuer and audience', async () => {
    await expect(verifyBearer(await sign({}, otherPriv), pub, opts)).rejects.toBeInstanceOf(AuthError);
    await expect(verifyBearer(await sign({}, priv, { ...opts, issuer: 'https://evil.test' }), pub, opts)).rejects.toBeInstanceOf(AuthError);
    await expect(verifyBearer(await sign({}, priv, { ...opts, audience: 'other' }), pub, opts)).rejects.toBeInstanceOf(AuthError);
  });
  it('rejects garbage', async () => {
    await expect(verifyBearer('not.a.jwt', pub, opts)).rejects.toMatchObject({ status: 401 });
  });
});
