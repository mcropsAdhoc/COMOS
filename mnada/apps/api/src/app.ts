import Fastify, { type FastifyInstance } from 'fastify';
import { authenticate, requireRole, type KeyResolver } from './auth.js';
import type { KeyProvider } from './crypto.js';
import { toApiError } from './errors.js';
import { registerRoutes } from './routes.js';
import type { SettlementDeps } from './settlement.js';
import type { Config } from './config.js';
import type { Db } from './db.js';

export interface AppDeps {
  config: Pick<Config, 'MNADA_MODE' | 'OIDC_ISSUER' | 'OIDC_AUDIENCE' | 'LOG_LEVEL'>;
  db: Db;
  keys: KeyResolver;
  fieldKeys: KeyProvider;
  settlement?: SettlementDeps;
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const app = Fastify({
    logger: {
      level: deps.config.LOG_LEVEL,
      // Personal data and credentials never reach logs.
      redact: ['req.headers.authorization', 'req.headers.cookie', '*.account_number', '*.msisdn', '*.email'],
    },
  });

  app.decorateRequest('principal', null);
  app.addHook('onRequest', authenticate(deps.keys, { issuer: deps.config.OIDC_ISSUER, audience: deps.config.OIDC_AUDIENCE }));

  // One error format everywhere: { error: { code, message } }
  app.setErrorHandler((err: unknown, _req, reply) => {
    const e = toApiError(err);
    if (e.status >= 500) app.log.error({ err }, 'unhandled error');
    return reply.status(e.status).send({ error: { code: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) } });
  });

  app.get('/healthz', async () => ({ status: 'ok' }));

  app.get('/readyz', async (_req, reply) => {
    try {
      await deps.db.query('SELECT 1');
      return { status: 'ready', mode: deps.config.MNADA_MODE };
    } catch {
      return reply.status(503).send({ error: { code: 'not_ready', message: 'database unavailable' } });
    }
  });

  app.get('/v1/whoami', { preHandler: requireRole('business_maker', 'business_approver', 'partner_operator', 'mnada_operations', 'compliance_officer', 'administrator') }, async (req) => ({
    userId: req.principal!.userId,
    organisationId: req.principal!.organisationId,
    roles: req.principal!.roles,
  }));

  registerRoutes(app, { db: deps.db, fieldKeys: deps.fieldKeys, ...(deps.settlement ? { settlement: deps.settlement } : {}) });
  return app;
}
