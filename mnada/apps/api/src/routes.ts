import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { CURRENCY_CODES, money } from '@mnada/shared';
import { RAILS } from '@mnada/policy';
import { enterApproval, confirmApproval } from './approvals.js';
import { AuthError, requireRole as guard, type Principal, type Role, ROLES } from './auth.js';
import { createBeneficiary } from './beneficiaries.js';
import { type Db } from './db.js';
import type { KeyProvider } from './crypto.js';
import { createOrganisation, setKybStatus } from './organisations.js';
import { approvePayment, createPayment, getPaymentAs, transitionPaymentAs } from './payments.js';
import { loadQuote } from './quotes.js';
import { handleWebhook, type SettlementDeps } from './settlement.js';
import { withTransaction } from './db.js';
import { scopeFor } from './authz.js';

const country = z.string().regex(/^[A-Z]{2}$/);
const moneyBody = z.object({ amount: z.string().regex(/^\d+$/), currency: z.enum(CURRENCY_CODES as [string, ...string[]]) });
const id = z.object({ id: z.uuid() });

interface RouteDef {
  method: 'GET' | 'POST';
  path: string;
  summary: string;
  roles: readonly Role[]; // empty = any authenticated user
  write?: boolean;        // requires an Idempotency-Key header
  body?: z.ZodType;
}
const registry: RouteDef[] = [];

const principalOf = (req: FastifyRequest): Principal => {
  if (!req.principal) throw new AuthError(401, 'authentication required');
  return req.principal;
};
function idemKey(req: FastifyRequest): string {
  const k = req.headers['idempotency-key'];
  if (typeof k !== 'string' || k.length < 1 || k.length > 200) {
    throw Object.assign(new Error('Idempotency-Key header (1-200 characters) is required'), { statusCode: 400 });
  }
  return k;
}

export interface RouteDeps { db: Db; fieldKeys: KeyProvider; settlement?: SettlementDeps }

export function registerRoutes(app: FastifyInstance, deps: RouteDeps): void {
  const { db } = deps;
  const route = <B extends z.ZodType | undefined>(def: Omit<RouteDef, 'body'> & { body?: B }, handler: (req: FastifyRequest, body: B extends z.ZodType ? z.infer<B> : undefined, p: Principal) => Promise<{ status?: number; data: unknown; replayed?: boolean }>) => {
    registry.push(def as RouteDef);
    app.route({
      method: def.method,
      url: def.path,
      preHandler: def.roles.length ? guard(...def.roles) : guard(...ROLES),
      handler: async (req, reply) => {
        const p = principalOf(req);
        const body = (def.body ? def.body.parse(req.body) : undefined) as never;
        const out = await handler(req, body, p);
        if (out.replayed) reply.header('Idempotent-Replayed', 'true');
        return reply.status(out.status ?? 200).send(out.data);
      },
    });
  };

  route({ method: 'GET', path: '/v1/corridors', summary: 'List enabled corridors', roles: [] }, async () => {
    const r = await db.query('SELECT source_country, destination_country, source_currency, destination_currency, min_amount, max_amount FROM corridor WHERE enabled ORDER BY 1,2');
    return { data: { items: r.rows.map((c) => ({ sourceCountry: c.source_country.trim(), destinationCountry: c.destination_country.trim(), sourceCurrency: c.source_currency.trim(), destinationCurrency: c.destination_currency.trim(), minAmount: String(c.min_amount), maxAmount: String(c.max_amount) })), nextCursor: null } };
  });

  route({ method: 'POST', path: '/v1/organisations', summary: 'Start onboarding an organisation', roles: ['mnada_operations', 'administrator'], write: true,
    body: z.object({ legalName: z.string().min(1).max(200), country, registrationNumber: z.string().min(1).max(100) }) },
  async (_req, body, p) => ({ status: 201, data: await createOrganisation(db, p, body) }));

  route({ method: 'POST', path: '/v1/organisations/:id/kyb', summary: 'Record a KYB decision', roles: ['compliance_officer'], write: true,
    body: z.object({ status: z.enum(['in_review', 'verified', 'rejected', 'suspended']), reason: z.string().min(1).max(500) }) },
  async (req, body, p) => ({ data: await setKybStatus(db, p, id.parse(req.params).id, body.status, body.reason) }));

  route({ method: 'POST', path: '/v1/beneficiaries', summary: 'Add a beneficiary (details are encrypted)', roles: ['business_maker'], write: true,
    body: z.object({ name: z.string().min(1).max(200), country, payoutMethod: z.enum(['bank', 'mobile_money']), accountDetails: z.record(z.string(), z.string().max(200)) }) },
  async (_req, body, p) => ({ status: 201, data: await createBeneficiary(db, deps.fieldKeys, p, { ...body, organisationId: p.organisationId ?? '' }) }));

  route({ method: 'POST', path: '/v1/payments', summary: 'Create a draft payment', roles: ['business_maker'], write: true,
    body: z.object({ beneficiaryId: z.uuid(), amount: moneyBody, sourceCountry: country, destinationCountry: country, rail: z.enum(RAILS as unknown as [string, ...string[]]).default('local_netting') }) },
  async (req, body, p) => {
    const r = await createPayment(db, { principal: p, organisationId: p.organisationId ?? '', beneficiaryId: body.beneficiaryId,
      amount: money(BigInt(body.amount.amount), body.amount.currency as never), sourceCountry: body.sourceCountry, destinationCountry: body.destinationCountry,
      rail: body.rail as never, idempotencyKey: idemKey(req) });
    return { status: r.replayed ? 200 : 201, data: r.value, replayed: r.replayed };
  });

  route({ method: 'POST', path: '/v1/payments/:id/submit', summary: 'Submit a draft payment (maker only)', roles: ['business_maker'], write: true },
  async (req, _b, p) => {
    const r = await transitionPaymentAs(db, p, { paymentId: id.parse(req.params).id, to: 'SUBMITTED', idempotencyKey: idemKey(req) });
    return { data: r.value, replayed: r.replayed };
  });

  route({ method: 'POST', path: '/v1/payments/:id/approve', summary: 'Approve a quoted payment (a different person from the maker)', roles: ['business_approver'], write: true },
  async (req, _b, p) => {
    const r = await approvePayment(db, p, { paymentId: id.parse(req.params).id, idempotencyKey: idemKey(req) });
    return { data: r.value, replayed: r.replayed };
  });

  route({ method: 'GET', path: '/v1/payments/:id', summary: 'Get a payment', roles: [] },
  async (req, _b, p) => {
    const pay = await getPaymentAs(db, p, id.parse(req.params).id);
    // The quote is read under the same tenant scope, so it is never shown across organisations.
    const quote = pay.quoteId ? await withTransaction(db, (tx) => loadQuote(tx, pay.quoteId!), scopeFor(p)) : null;
    return { data: { ...pay, quote } };
  });

  route({ method: 'POST', path: '/v1/admin/approvals', summary: 'Enter a regulator approval (step 1 of 2)', roles: ['administrator'], write: true,
    body: z.object({ country, rail: z.enum(RAILS as unknown as [string, ...string[]]), reference: z.string().min(1), evidenceFile: z.string().min(1), validFrom: z.coerce.date(), validTo: z.coerce.date() }) },
  async (_req, body, p) => ({ status: 201, data: { id: await enterApproval(db, p, { ...body, rail: body.rail as never }), status: 'awaiting_confirmation' } }));

  route({ method: 'POST', path: '/v1/admin/approvals/:id/confirm', summary: 'Confirm a regulator approval (step 2 of 2, a different administrator)', roles: ['administrator'], write: true },
  async (req, _b, p) => { await confirmApproval(db, p, id.parse(req.params).id); return { data: { status: 'confirmed' } }; });

  // Partner webhooks are authenticated by their signature, not by a user token. The raw bytes are what is signed.
  if (deps.settlement) {
    const settlement = deps.settlement;
    void app.register(async (hooks) => {
      hooks.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
      hooks.post('/v1/webhooks/:adapter', async (req, reply) => {
        const adapter = z.object({ adapter: z.string().regex(/^[a-z0-9-]{1,64}$/) }).parse(req.params).adapter;
        const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v[0] : v]));
        try {
          const out = await handleWebhook(settlement, adapter, headers, req.body as Buffer);
          return reply.status(200).send(out);
        } catch (e) {
          if (e instanceof Error && /signature|Unknown|unknown partner|no simulated/i.test(e.message)) return reply.status(401).send({ error: { code: 'unauthenticated', message: 'invalid webhook' } });
          throw e;
        }
      });
    });
  }

  app.get('/v1/openapi.json', async () => openApiDocument());
}

/** The OpenAPI document is generated from the same Zod schemas that validate requests. */
export function openApiDocument() {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const r of registry) {
    const path = r.path.replace(/:(\w+)/g, '{$1}');
    paths[path] ??= {};
    paths[path][r.method.toLowerCase()] = {
      summary: r.summary,
      'x-roles': r.roles.length ? r.roles : 'any authenticated role',
      parameters: [
        ...[...r.path.matchAll(/:(\w+)/g)].map((m) => ({ name: m[1], in: 'path', required: true, schema: { type: 'string', format: 'uuid' } })),
        ...(r.write ? [{ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', maxLength: 200 } }] : []),
      ],
      ...(r.body ? { requestBody: { required: true, content: { 'application/json': { schema: z.toJSONSchema(r.body, { io: 'input', unrepresentable: 'any' }) } } } } : {}),
      responses: { '200': { description: 'OK' }, default: { description: 'Error: { error: { code, message, details? } }' } },
    };
  }
  return { openapi: '3.1.0', info: { title: 'Mnada API', version: '0.2.0', description: 'Simulator-only (R8). Not a bank, wallet or licensed provider.' }, paths };
}
