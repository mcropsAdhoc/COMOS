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

/**
 * Several keys at once, one of them current. New data is encrypted under the current key; old data stays readable under the key id stored beside it,
 * until `rotateFieldKeys` has re-encrypted it. The seam for a managed key service is still `KeyProvider`: a KMS-backed provider replaces this class.
 */
export class KeyRing implements KeyProvider {
  private readonly keys = new Map<string, Buffer>();
  readonly keyId: string;
  constructor(current: { id: string; base64: string }, previous: ReadonlyArray<{ id: string; base64: string }> = []) {
    for (const k of [current, ...previous]) {
      if (!/^[a-z0-9._-]{1,40}$/.test(k.id)) throw new Error(`bad key id "${k.id}"`);
      if (this.keys.has(k.id)) throw new Error(`key id "${k.id}" appears twice`);
      const b = Buffer.from(k.base64, 'base64'); if (b.length !== 32) throw new Error(`key "${k.id}" must be 32 bytes (base64)`);
      this.keys.set(k.id, b);
    }
    this.keyId = current.id;
  }
  keyFor(keyId: string): Buffer { const k = this.keys.get(keyId); if (!k) throw new Error(`unknown key id ${keyId}`); return k; }
  ids(): string[] { return [...this.keys.keys()]; }
  /** previous = "id:base64,id2:base64" */
  static fromConfig(c: { FIELD_ENCRYPTION_KEY: string; FIELD_ENCRYPTION_KEY_ID: string; FIELD_ENCRYPTION_OLD_KEYS?: string | undefined }): KeyRing {
    const prev = (c.FIELD_ENCRYPTION_OLD_KEYS ?? '').split(',').map((x) => x.trim()).filter(Boolean).map((x) => { const i = x.indexOf(':'); if (i < 1) throw new Error('FIELD_ENCRYPTION_OLD_KEYS must be id:base64,id:base64'); return { id: x.slice(0, i), base64: x.slice(i + 1) }; });
    return new KeyRing({ id: c.FIELD_ENCRYPTION_KEY_ID, base64: c.FIELD_ENCRYPTION_KEY }, prev);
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
