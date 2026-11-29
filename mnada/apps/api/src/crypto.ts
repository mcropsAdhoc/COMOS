import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/** Field-level encryption (plan §9). The key provider is the seam for a managed key service (KMS/HSM). */
export interface KeyProvider {
  readonly keyId: string;
  keyFor(keyId: string): Buffer;
}

export class LocalKeyProvider implements KeyProvider {
  private readonly key: Buffer;
  constructor(base64Key: string, readonly keyId = 'local-dev-1') {
    this.key = Buffer.from(base64Key, 'base64');
    if (this.key.length !== 32) throw new Error('field encryption key must be 32 bytes (base64)');
  }
  keyFor(keyId: string): Buffer {
    if (keyId !== this.keyId) throw new Error(`unknown key id ${keyId}`);
    return this.key;
  }
}

/** Layout: 12-byte IV | 16-byte tag | ciphertext. The AAD binds the ciphertext to its owner row. */
export function encryptJson(keys: KeyProvider, value: unknown, aad: string): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', keys.keyFor(keys.keyId), iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(JSON.stringify(value), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]);
}

export function decryptJson<T>(keys: KeyProvider, keyId: string, blob: Buffer, aad: string): T {
  const d = createDecipheriv('aes-256-gcm', keys.keyFor(keyId), blob.subarray(0, 12));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(blob.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(blob.subarray(28)), d.final()]).toString('utf8')) as T;
}
