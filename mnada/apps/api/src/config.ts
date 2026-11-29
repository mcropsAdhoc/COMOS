import { z } from 'zod';

/**
 * R8: until written go-live sign-off the system runs only against simulators and testnets.
 * The only accepted modes are therefore 'simulator' and 'testnet'. There is deliberately no 'live'.
 */
const schema = z.object({
  MNADA_MODE: z.enum(['simulator', 'testnet']).default('simulator'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.string().min(1),
  OIDC_ISSUER: z.string().url(),
  OIDC_AUDIENCE: z.string().min(1),
  OIDC_JWKS_URI: z.string().url(),
  /** Dev-only local key (base64, 32 bytes). Production uses a managed key service (plan §9). */
  FIELD_ENCRYPTION_KEY: z.string().min(1).optional(),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`invalid configuration: ${issues}`);
  }
  return parsed.data;
}
