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
import { listExceptions, resolveException } from './exceptions.js';
import { runNetting } from './netting.js';
import { reconcileStatements } from './statements.js';
import { confirmFee, enterFee } from './fees.js';
import { confirmPartnerAccount, enterPartnerAccount } from './partner-accounts.js';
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

  route({ method: 'POST', path: '/v1/admin/partner-accounts', summary: 'Enter a partner settlement account (step 1 of 2; details are encrypted)', roles: ['administrator'], write: true,
    body: z.object({ adapterKey: z.string().regex(/^[a-z0-9-]{1,64}$/), currency: z.enum(CURRENCY_CODES as [string, ...string[]]), details: z.record(z.string(), z.string().max(200)) }) },
  async (_req, body, p) => ({ status: 201, data: { id: await enterPartnerAccount(db, deps.fieldKeys, p, { ...body, currency: body.currency as never }), status: 'awaiting_confirmation' } }));
  route({ method: 'POST', path: '/v1/admin/partner-accounts/:id/confirm', summary: 'Confirm a partner settlement account (step 2 of 2, a different administrator)', roles: ['administrator'], write: true },
  async (req, _b, p) => { await confirmPartnerAccount(db, p, id.parse(req.params).id); return { data: { status: 'confirmed' } }; });
  route({ method: 'POST', path: '/v1/admin/fees', summary: 'Enter a fee change in basis points (step 1 of 2)', roles: ['administrator'], write: true,
    body: z.object({ bps: z.number().int().min(0).max(1000), sourceCountry: country.optional(), destinationCountry: country.optional(), validFrom: z.coerce.date() })
      .refine((b) => (b.sourceCountry === undefined) === (b.destinationCountry === undefined), { message: 'give both countries or neither' }) },
  async (_req, body, p) => ({ status: 201, data: { id: await enterFee(db, p, { bps: body.bps, validFrom: body.validFrom, ...(body.sourceCountry ? { sourceCountry: body.sourceCountry, destinationCountry: body.destinationCountry! } : {}) }), status: 'awaiting_confirmation' } }));
  route({ method: 'POST', path: '/v1/admin/fees/:id/confirm', summary: 'Confirm a fee change (step 2 of 2, a different administrator)', roles: ['administrator'], write: true },
  async (req, _b, p) => { await confirmFee(db, p, id.parse(req.params).id); return { data: { status: 'confirmed' } }; });

  route({ method: 'POST', path: '/v1/admin/approvals/:id/confirm', summary: 'Confirm a regulator approval (step 2 of 2, a different administrator)', roles: ['administrator'], write: true },
  async (req, _b, p) => { await confirmApproval(db, p, id.parse(req.params).id); return { data: { status: 'confirmed' } }; });

  const page = z.object({ limit: z.coerce.number().int().min(1).max(200).optional(), cursor: z.string().max(500).optional() });
  route({ method: 'GET', path: '/v1/ops/exceptions', summary: 'The exception queue (open by default), cursor-paginated', roles: ['mnada_operations', 'compliance_officer', 'partner_operator'] },
  async (req, _b, p) => {
    const q = page.extend({ status: z.enum(['open', 'resolved', 'all']).optional(), kind: z.string().max(80).optional() }).parse(req.query);
    return { data: await listExceptions(db, p, { ...(q.status ? { status: q.status } : {}), ...(q.kind ? { kind: q.kind } : {}), ...(q.limit ? { limit: q.limit } : {}), ...(q.cursor ? { cursor: q.cursor } : {}) }) };
  });
  route({ method: 'POST', path: '/v1/ops/exceptions/:id/resolve', summary: 'Close an exception with a written resolution', roles: ['mnada_operations', 'compliance_officer'], write: true,
    body: z.object({ resolution: z.string().min(5).max(1000) }) },
  async (req, body, p) => ({ data: await resolveException(db, p, id.parse(req.params).id, body.resolution) }));

  if (deps.settlement) {
    const sd = deps.settlement;
    route({ method: 'POST', path: '/v1/ops/netting-runs', summary: 'Net every paid, un-netted payment up to the window end, per partner pair', roles: ['mnada_operations'], write: true,
      body: z.object({ windowEnd: z.coerce.date().optional() }) },
    async (req, body, p) => {
      idemKey(req); // required for every write; running twice is also harmless because a payment is netted at most once
      const batches = await runNetting(sd, { actor: { id: p.userId }, ...(body.windowEnd ? { windowEnd: body.windowEnd } : {}) });
      return { status: 201, data: { batches: batches.map((b) => ({ ...b, grossAtoB: String(b.grossAtoB), grossBtoA: String(b.grossBtoA), offset: String(b.offset), residual: String(b.residual), positionA: String(b.positionA), positionB: String(b.positionB) })) } };
    });
    route({ method: 'POST', path: '/v1/ops/reconciliations', summary: 'Import a partner statement and reconcile it against our books', roles: ['mnada_operations', 'partner_operator'], write: true,
      body: z.object({ adapterKey: z.string().regex(/^[a-z0-9-]{1,64}$/), from: z.coerce.date(), to: z.coerce.date() }) },
    async (req, body, p) => { idemKey(req); return { data: await reconcileStatements(sd, body.adapterKey, body.from, body.to, p.userId) }; });
  }

  route({ method: 'GET', path: '/v1/statements', summary: "The organisation's payments with amounts, fees and state, cursor-paginated", roles: ['business_maker', 'business_approver'] },
  async (req, _b, p) => {
    const q = page.parse(req.query);
    let after: { t: string; id: string } | null = null;
    if (q.cursor) { try { after = JSON.parse(Buffer.from(q.cursor, 'base64url').toString('utf8')); } catch { throw Object.assign(new Error('invalid cursor'), { statusCode: 400 }); } }
    const limit = q.limit ?? 50;
    const rows = await withTransaction(db, async (tx) => (await tx.query(
      `SELECT p.id, p.state, p.amount, p.currency, p.created_at, p.created_at::text AS created_text, p.paid_at, q.fee_amount, q.dest_amount, q.dest_currency
         FROM payment p LEFT JOIN quote q ON q.id = p.quote_id
        WHERE ($1::timestamptz IS NULL OR (p.created_at, p.id) < ($1, $2::uuid)) ORDER BY p.created_at DESC, p.id DESC LIMIT $3`, [after?.t ?? null, after?.id ?? null, limit + 1])).rows, scopeFor(p));
    const items = rows.slice(0, limit).map((r) => ({ paymentId: r.id, state: r.state, amount: { amount: String(r.amount), currency: String(r.currency).trim() }, fee: r.fee_amount === null ? null : String(r.fee_amount),
      destination: r.dest_amount === null ? null : { amount: String(r.dest_amount), currency: String(r.dest_currency).trim() }, createdAt: r.created_at, paidAt: r.paid_at }));
    const last = rows.length > limit ? rows[limit - 1] : null;
    return { data: { items, nextCursor: last ? Buffer.from(JSON.stringify({ t: last.created_text, id: last.id })).toString('base64url') : null } };
  });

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
