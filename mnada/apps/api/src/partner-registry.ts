import { type AdapterRegistry, type CollectionAdapter, HttpPartnerAdapter, type HttpPartnerConfig, type LiquidityProvider, type PayoutAdapter, type StablecoinRail } from '@mnada/adapters';
import { CURRENCY_CODES, type CurrencyCode } from '@mnada/shared';
import { z } from 'zod';

const endpoint = z.object({
  url: z.string().url(),
  /** The NAME of the environment variable holding the shared secret. The secret itself never appears in this setting. */
  secretEnv: z.string().regex(/^[A-Z][A-Z0-9_]{2,60}$/),
  currencies: z.array(z.enum(CURRENCY_CODES as [string, ...string[]])).min(1),
  rails: z.array(z.string()).optional(),
  tokens: z.array(z.string()).optional(),
});
const endpoints = z.record(z.string().regex(/^[a-z0-9-]{1,64}$/), endpoint);

/** Turns PARTNER_ENDPOINTS (JSON) plus the named secrets into adapter settings. Every problem names the setting, never a secret's value. */
export function parseEndpoints(json: string, env: NodeJS.ProcessEnv, insecureHosts: readonly string[] = []): Record<string, HttpPartnerConfig> {
  let raw: unknown; try { raw = JSON.parse(json); } catch { throw new Error('PARTNER_ENDPOINTS is not valid JSON'); }
  const parsed = endpoints.safeParse(raw); if (!parsed.success) throw new Error(`PARTNER_ENDPOINTS: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  const out: Record<string, HttpPartnerConfig> = {};
  for (const [key, e] of Object.entries(parsed.data)) {
    const secret = env[e.secretEnv]; if (!secret || secret.length < 16) throw new Error(`${e.secretEnv} (the secret for partner ${key}) is missing or shorter than 16 characters`);
    out[key] = { adapterKey: key, baseUrl: e.url, secret, currencies: e.currencies as CurrencyCode[], ...(e.rails ? { rails: e.rails } : {}), ...(e.tokens ? { tokens: e.tokens } : {}), ...(insecureHosts.length ? { allowInsecureHosts: insecureHosts } : {}) };
  }
  return out;
}

/**
 * Every partner, collection, stablecoin and liquidity call goes to the partner's endpoint over the reference wire protocol. Used against a mock partner
 * host today, and against a partner's sandbox once its specification has been adapted into the adapter. An unconfigured partner is an error, never a fallback.
 */
export class HttpRegistry implements AdapterRegistry {
  private readonly cache = new Map<string, HttpPartnerAdapter>();
  constructor(private readonly cfgs: Record<string, HttpPartnerConfig>) {}
  private get(key: string): HttpPartnerAdapter {
    let a = this.cache.get(key); if (a) return a;
    const c = this.cfgs[key]; if (!c) throw new Error(`no endpoint is configured for partner ${key}`);
    a = new HttpPartnerAdapter(c); this.cache.set(key, a); return a;
  }
  keys(): string[] { return Object.keys(this.cfgs); }
  payout(k: string): PayoutAdapter { return this.get(k); }
  collection(k: string): CollectionAdapter { return this.get(k); }
  stablecoin(k: string): StablecoinRail { return this.get(k); }
  liquidity(k: string): LiquidityProvider { return this.get(k); }
}
