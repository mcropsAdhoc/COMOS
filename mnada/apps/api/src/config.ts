import { z } from 'zod';

/**
 * R8: until written go-live sign-off the system runs only against simulators and testnets.
 * The only accepted modes are therefore 'simulator' and 'testnet'. There is deliberately no 'live'.
 */
const schema = z.object({
  MNADA_MODE: z.enum(['simulator', 'testnet']).default('simulator'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.string().min(1),
  /** Separate logins for tenant and staff transactions. Required outside plain simulator mode. */
  DATABASE_URL_TENANT: z.string().min(1).optional(),
  DATABASE_URL_STAFF: z.string().min(1).optional(),
  OIDC_ISSUER: z.string().url(),
  OIDC_AUDIENCE: z.string().min(1),
  OIDC_JWKS_URI: z.string().url(),
  /** Dev-only local key (base64, 32 bytes). Production uses a managed key service (plan §9). */
  FIELD_ENCRYPTION_KEY: z.string().min(1).optional(),
  /** 'simulator' uses the MOCK key service (envelope encryption with wrapped keys). There is no real key service yet. */
  FIELD_ENCRYPTION_KMS: z.enum(['none', 'simulator']).default('none'),
  /** id:wrapped,id:wrapped, made with `npm run kms-wrap`. Needed when FIELD_ENCRYPTION_KMS is not 'none'. */
  FIELD_ENCRYPTION_WRAPPED_KEYS: z.string().optional(),
  /** Development value that seeds the mock key service. It protects nothing. */
  KMS_SIMULATOR_MASTER_KEY: z.string().min(8).optional(),
  /** 'simulator': in-process mock partners. 'http': each partner is reached over the reference wire protocol at PARTNER_ENDPOINTS (a mock host now, a partner's sandbox later). */
  PARTNER_REGISTRY: z.enum(['simulator', 'http']).default('simulator'),
  /** JSON: { "<partner key>": { "url": "...", "secretEnv": "NAME_OF_SECRET_VARIABLE", "currencies": ["UGX"], "rails": ["bank"], "tokens": [] } } */
  PARTNER_ENDPOINTS: z.string().optional(),
  /** Host names (for example a compose service) allowed over plain http. For mock partners only. */
  PARTNER_INSECURE_HOSTS: z.string().optional(),
  /** The id stored beside everything encrypted under FIELD_ENCRYPTION_KEY. Change it when you rotate, and list the old key in FIELD_ENCRYPTION_OLD_KEYS (id:base64,id:base64) until `npm run rotate-keys` has re-encrypted everything. */
  FIELD_ENCRYPTION_KEY_ID: z.string().regex(/^[a-z0-9._-]{1,40}$/).default('local-dev-1'),
  FIELD_ENCRYPTION_OLD_KEYS: z.string().optional(),
  /** Lets a metrics scraper read /metrics. Leave unset and the endpoint does not exist. */
  METRICS_TOKEN: z.string().min(24).optional(),
  /** Where alerts are posted (a pager or chat bridge you control). Without it alerts only reach the log, which wakes nobody. */
  ALERT_WEBHOOK_URL: z.string().url().optional(),
  ALERT_WEBHOOK_SECRET: z.string().min(16).optional(),
  /** Stablecoin peg tolerance and confirm time; a two-person-approved setting overrides these (see stablecoin-settings.ts). */
  STABLECOIN_MAX_DEPEG_BPS: z.coerce.number().int().min(1).max(500).default(50),
  STABLECOIN_CONFIRM_SECONDS: z.coerce.number().int().min(60).max(86_400).default(900),
  AUCTION_SECONDS: z.coerce.number().int().min(30).max(86_400).default(300),
  AUCTION_RESERVE_BPS: z.coerce.number().int().min(0).max(1000).default(100),
  /** 'database' makes the request limit hold across every API process (one small write per request); 'memory' limits each process on its own. */
  RATE_LIMIT_STORE: z.enum(['memory', 'database']).default('memory'),
  /** Score at which a payment is put in the review queue (advisory; 20 to 95). `GET /v1/ops/insights/quality` suggests a value from reviewers' verdicts. */
  MONITOR_REVIEW_AT: z.coerce.number().int().min(20).max(95).default(60),
  /** Share of UNFLAGGED payments (in basis points) also queued for a quick audit review, so what is being missed can be estimated. */
  MONITOR_SAMPLE_BPS: z.coerce.number().int().min(0).max(2000).default(200),
  /** Set only when a trusted proxy sets X-Forwarded-For. */
  TRUST_PROXY: z.enum(['true', 'false']).default('false'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`invalid configuration: ${issues}`);
  }
  // A testnet is the nearest thing to production this system is allowed to be: it never runs on one all-powerful database login.
  if (parsed.data.MNADA_MODE === 'testnet' && (!parsed.data.DATABASE_URL_TENANT || !parsed.data.DATABASE_URL_STAFF)) {
    throw new Error('invalid configuration: testnet mode requires DATABASE_URL_TENANT and DATABASE_URL_STAFF (separate database logins)');
  }
  if (parsed.data.PARTNER_REGISTRY === 'http' && !parsed.data.PARTNER_ENDPOINTS) throw new Error('invalid configuration: PARTNER_REGISTRY=http requires PARTNER_ENDPOINTS');
  if (parsed.data.FIELD_ENCRYPTION_KMS !== 'none' && !parsed.data.FIELD_ENCRYPTION_WRAPPED_KEYS) throw new Error('invalid configuration: FIELD_ENCRYPTION_KMS requires FIELD_ENCRYPTION_WRAPPED_KEYS');
  if (parsed.data.FIELD_ENCRYPTION_KMS === 'none' && !parsed.data.FIELD_ENCRYPTION_KEY) throw new Error('invalid configuration: FIELD_ENCRYPTION_KEY is required (or use a key service)');
  return parsed.data;
}
