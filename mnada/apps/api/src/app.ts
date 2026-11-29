import Fastify, { type FastifyInstance } from 'fastify';
import { AuthError, authenticate, requireRole, type KeyResolver } from './auth.js';
import type { Config } from './config.js';
import type { Db } from './db.js';

export interface AppDeps {
  config: Pick<Config, 'MNADA_MODE' | 'OIDC_ISSUER' | 'OIDC_AUDIENCE' | 'LOG_LEVEL'>;
  db: Db;
  keys: KeyResolver;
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
  app.setErrorHandler((err: Error, _req, reply) => {
    if (err instanceof AuthError) {
      return reply.status(err.status).send({ error: { code: err.status === 401 ? 'unauthenticated' : 'forbidden', message: err.message } });
    }
    const code = (err as { statusCode?: unknown }).statusCode;
    const status = typeof code === 'number' ? code : 500;
    if (status >= 500) app.log.error({ err }, 'unhandled error');
    return reply.status(status).send({ error: { code: status >= 500 ? 'internal' : 'bad_request', message: status >= 500 ? 'internal error' : err.message } });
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

  return app;
}
