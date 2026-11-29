import Fastify, { type FastifyInstance } from 'fastify';
import { authenticate, requireRole, type KeyResolver } from './auth.js';
import type { KeyProvider } from './crypto.js';
import { toApiError } from './errors.js';
import { registerRoutes } from './routes.js';
import type { SettlementDeps } from './settlement.js';
import { RateLimiter, SharedRateLimiter, type Limiter } from './rate-limit.js';
import { metrics, renderDatabaseGauges } from './metrics.js';
import { timingSafeEqual } from 'node:crypto';
import type { Notifier } from './notifier.js';
import type { Thresholds } from './alerts.js';
import { randomUUID } from 'node:crypto';
import type { Writable } from 'node:stream';
import type { Config } from './config.js';
import type { Db } from './db.js';

export interface AppDeps {
  config: Pick<Config, 'MNADA_MODE' | 'OIDC_ISSUER' | 'OIDC_AUDIENCE' | 'LOG_LEVEL'>;
  db: Db;
  keys: KeyResolver;
  fieldKeys: KeyProvider;
  settlement?: SettlementDeps;
  /** Requests per minute: per organisation (or user, for staff), and per address for callers who are not signed in. */
  rateLimit?: { perMinute?: number; anonPerMinute?: number; now?: () => number; store?: 'memory' | 'database' };
  /** Honour X-Forwarded-For (set only when a trusted proxy sets it; otherwise clients could choose their own address). */
  trustProxy?: boolean;
  /** Where log lines go. Tests capture them to prove nothing sensitive is written. */
  logStream?: Writable;
  hsts?: boolean;
  /** Bearer token that lets a metrics scraper read /metrics. Unset = the endpoint does not exist. */
  metricsToken?: string;
  notifier?: Notifier;
  alertThresholds?: Thresholds;
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const app: FastifyInstance = Fastify({
    bodyLimit: 256 * 1024,                       // nothing legitimate here is larger; a bigger body is refused before it is parsed
    trustProxy: deps.trustProxy ?? false,
    genReqId: (req) => { const h = req.headers['x-request-id']; return typeof h === 'string' && /^[\w.-]{8,64}$/.test(h) ? h : randomUUID(); },
    logger: {
      level: deps.config.LOG_LEVEL,
      ...(deps.logStream ? { stream: deps.logStream } : {}),
      // Personal data and credentials never reach logs.
      redact: { paths: ['req.headers.authorization', 'req.headers.cookie', 'req.headers["x-mnada-signature"]', 'req.body', '*.account_number', '*.accountDetails', '*.msisdn', '*.email', '*.phone_number', '*.password', '*.token'], censor: '[redacted]' },
      serializers: { req: (r: { method?: string; url?: string; id?: string }) => ({ method: r.method ?? '', url: (r.url ?? '').split('?')[0] ?? '', id: r.id ?? '' }) },   // the query string is never logged either
    },
  }) as unknown as FastifyInstance;

  // An empty body with a JSON content type means "no body" (many clients send that header on every POST); malformed JSON is still refused.
  app.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: 256 * 1024 }, (_req, body, done) => {
    if (body === '' || body === undefined) return done(null, undefined);
    try { done(null, JSON.parse(body as string)); } catch { done(Object.assign(new Error('the request body is not valid JSON'), { statusCode: 400 }), undefined); }
  });

  // Every response: no sniffing, no framing, never cached, no referrer. There is deliberately no CORS: browsers talk to the portal, not to this API.
  app.addHook('onSend', async (req, reply) => {
    reply.header('x-request-id', req.id);
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
    reply.header('cross-origin-resource-policy', 'same-origin');
    if (req.url.startsWith('/v1/') && !reply.hasHeader('cache-control')) reply.header('cache-control', 'no-store');
    if (deps.hsts) reply.header('strict-transport-security', 'max-age=63072000; includeSubDomains');
  });

  const perMinute = deps.rateLimit?.perMinute ?? 600; const anonPerMinute = deps.rateLimit?.anonPerMinute ?? 60;
  const shared = deps.rateLimit?.store === 'database';
  const limiter: Limiter = shared ? new SharedRateLimiter({ query: (q, p) => deps.db.query(q, p as never) as never }, perMinute) : new RateLimiter(perMinute, deps.rateLimit?.now);
  const anonLimiter: Limiter = shared ? new SharedRateLimiter({ query: (q, p) => deps.db.query(q, p as never) as never }, anonPerMinute) : new RateLimiter(anonPerMinute, deps.rateLimit?.now);

  app.decorateRequest('principal', null);
  const authn = authenticate(deps.keys, { issuer: deps.config.OIDC_ISSUER, audience: deps.config.OIDC_AUDIENCE });
  app.addHook('onRequest', async (req, reply) => {
    // Limit before doing any work for the caller, signature checks included, and never on the probes a load balancer uses.
    if (req.url === '/healthz' || req.url === '/readyz' || req.url === '/livez') return;
    if (req.url === '/metrics') return;            // protected by its own token; scrapers must not be starved by customer traffic
    const bearer = req.headers.authorization?.startsWith('Bearer ');
    // An organisation is limited as a whole, however many users or tokens it has. Callers with no valid token are limited by address.
    let authError: unknown;
    await authn(req).catch((e: unknown) => { authError = e; });
    const key = req.principal ? (req.principal.organisationId ? `org:${req.principal.organisationId}` : `user:${req.principal.userId}`) : `ip:${req.ip}`;
    const d = await (req.principal ? limiter : anonLimiter).take(bearer && !req.principal ? `bad:${req.ip}` : key);
    reply.header('ratelimit-limit', d.limit); reply.header('ratelimit-remaining', d.remaining);
    if (!d.allowed) {
      reply.header('retry-after', d.retryAfterSeconds);
      return reply.status(429).send({ error: { code: 'rate_limited', message: `too many requests; retry in ${d.retryAfterSeconds} seconds` } });
    }
    if (authError) throw authError;               // a bad token still gets the standard 401, after the limit check
  });

  // One error format everywhere: { error: { code, message } }
  app.setErrorHandler((err: unknown, _req, reply) => {
    const e = toApiError(err);
    if (e.status >= 500) app.log.error({ err }, 'unhandled error');
    return reply.status(e.status).send({ error: { code: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) } });
  });

  // What a metrics system needs to see, without personal data in any label: route templates, never paths.
  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions?.url ?? 'unmatched';
    metrics.inc('mnada_http_requests_total', 'HTTP requests by method, route template and status', { method: req.method, route, status: String(reply.statusCode) });
    metrics.observe('mnada_http_request_seconds', 'HTTP request duration', reply.elapsedTime / 1000, { method: req.method, route });
  });

  app.get('/healthz', async () => ({ status: 'ok' }));
  app.get('/livez', async () => ({ status: 'alive' }));   // the process is up; says nothing about the database, so a database blip never restarts it

  app.get('/metrics', async (req, reply) => {
    const want = deps.metricsToken;
    if (!want) return reply.status(404).send({ error: { code: 'not_found', message: 'not found' } });
    const given = Buffer.from((req.headers.authorization ?? '').replace(/^Bearer /, '')); const expected = Buffer.from(want);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return reply.status(401).send({ error: { code: 'unauthenticated', message: 'invalid token' } });
    return reply.type('text/plain; version=0.0.4').send(metrics.render() + (await renderDatabaseGauges(deps.db)));
  });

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

  registerRoutes(app, { db: deps.db, fieldKeys: deps.fieldKeys, mode: deps.config.MNADA_MODE, ...(deps.settlement ? { settlement: deps.settlement } : {}), ...(deps.notifier ? { notifier: deps.notifier } : {}), ...(deps.alertThresholds ? { thresholds: deps.alertThresholds } : {}) });
  return app;
}
