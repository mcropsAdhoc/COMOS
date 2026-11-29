import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { KeyRing } from './crypto.js';

/**
 * The seam for a managed key service. The application never holds a data key at rest: configuration carries each data key WRAPPED by the service,
 * and at start-up the service unwraps them into memory. Rotating or revoking access happens in the service, not in this repository.
 * No real KMS is integrated (none has been chosen); `SimulatedKms` stands in for one so the whole path can be built and tested.
 */
export interface KeyManagementService {
  readonly name: string;
  wrap(plain: Buffer, context: string): Promise<string>;
  unwrap(wrapped: string, context: string): Promise<Buffer>;
}

/**
 * A MOCK key service for simulator and testnet only. Its master key is derived from a development value, so it protects nothing: it exists to
 * exercise envelope encryption, the context binding (a wrapped key opens only for the context it was wrapped for), and outage and revoked-access
 * handling. It must never be mistaken for a key service, and `loadConfig` refuses it outside simulator and testnet.
 */
export class SimulatedKms implements KeyManagementService {
  readonly name = 'simulated-kms (MOCK)';
  private readonly master: Buffer; private denied = false; readonly calls = { wrap: 0, unwrap: 0 };
  constructor(masterSecret = 'mock-kms-development-master') { this.master = createHash('sha256').update(masterSecret).digest(); }
  /** Test control: access is withdrawn (a revoked grant, or an outage). Every call then fails, as a real service would. */
  deny(on = true): void { this.denied = on; }
  async wrap(plain: Buffer, context: string): Promise<string> {
    this.guard(); this.calls.wrap++;
    const iv = randomBytes(12); const c = createCipheriv('aes-256-gcm', this.master, iv); c.setAAD(Buffer.from(context));
    const ct = Buffer.concat([c.update(plain), c.final()]); return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
  }
  async unwrap(wrapped: string, context: string): Promise<Buffer> {
    this.guard(); this.calls.unwrap++;
    const b = Buffer.from(wrapped, 'base64'); if (b.length < 29) throw new Error('wrapped key is malformed');
    const d = createDecipheriv('aes-256-gcm', this.master, b.subarray(0, 12)); d.setAAD(Buffer.from(context)); d.setAuthTag(b.subarray(12, 28));
    try { return Buffer.concat([d.update(b.subarray(28)), d.final()]); } catch { throw new Error('the key service refused to unwrap this key (wrong context, or not wrapped by this service)'); }
  }
  private guard(): void { if (this.denied) throw new Error('the key service is unavailable or access was revoked'); }
}

export const keyContext = (id: string) => `field-key:${id}`;

/** Makes a new data key and returns it wrapped, ready to put in FIELD_ENCRYPTION_WRAPPED_KEYS as `id:wrapped`. The key itself is never returned. */
export async function newWrappedKey(kms: KeyManagementService, id: string): Promise<string> {
  return `${id}:${await kms.wrap(randomBytes(32), keyContext(id))}`;
}

/** Unwraps every configured data key through the service. The current key must be among them. Fails closed: no service, no keys, no start. */
export async function keyRingFromKms(kms: KeyManagementService, currentId: string, wrappedSpec: string): Promise<KeyRing> {
  const entries = wrappedSpec.split(',').map((x) => x.trim()).filter(Boolean).map((x) => { const i = x.indexOf(':'); if (i < 1) throw new Error('FIELD_ENCRYPTION_WRAPPED_KEYS must be id:wrapped,id:wrapped'); return { id: x.slice(0, i), wrapped: x.slice(i + 1) }; });
  const keys = new Map<string, string>();
  for (const e of entries) keys.set(e.id, (await kms.unwrap(e.wrapped, keyContext(e.id))).toString('base64'));
  const current = keys.get(currentId); if (!current) throw new Error(`the current key id "${currentId}" is not in FIELD_ENCRYPTION_WRAPPED_KEYS`);
  return new KeyRing({ id: currentId, base64: current }, [...keys].filter(([id]) => id !== currentId).map(([id, base64]) => ({ id, base64 })));
}
