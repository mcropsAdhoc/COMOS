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
import { approvePayment, createPayment, getPaymentAs, PaymentNotFoundError, transitionPaymentAs } from './payments.js';
import { countsByState, listBatches, listBeneficiaries, listMemberships, listOrganisations, listPayments, opsSummary, paymentDetailForStaff, paymentTimeline, pendingConfirmations, statementCsv } from './queries.js';
import { addMembership, setRiskTier } from './organisations.js';
import { screenSubject } from './screening.js';
import { approveResidualAfterFxMove } from './netting.js';
import { appendAudit } from './audit.js';
import { explainForPayment, forecastQueue, monitoringFor, qualityReport, recordFeedback, triageQueue } from './insights.js';
import { balancesAsOf } from './ledger.js';
import { confirmAttemptClosure, listClosures, proposeAttemptClosure } from './attempt-closure.js';
import { confirmStablecoinSetting, enterStablecoinSetting, stablecoinLimits } from './stablecoin-settings.js';
import { confirmProviderApproval, enterProviderApproval, getAuction, openAuction, revokeProviderApproval } from './auction.js';
import { paymentReference, requote } from './settlement.js';
import { loadQuote } from './quotes.js';
import { handleWebhook, type SettlementDeps } from './settlement.js';
import { listExceptions, resolveException } from './exceptions.js';
import { DEFAULT_THRESHOLDS, syncAlerts, type Thresholds } from './alerts.js';
import { LogNotifier, type Notifier } from './notifier.js';
import { recordIntegrity, runIntegrity } from './integrity.js';
import { confirmEvidence, enterEvidence, readinessReport } from './readiness.js';
import { opsDeclareUnknownPayoutFailed } from './settlement.js';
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
/** Every registered route and the roles it admits (read-only view, for the authorization audit test and documentation). */
export const routeTable = (): ReadonlyArray<Pick<RouteDef, "method" | "path" | "roles">> => registry;

const requireRole2 = (p: Principal, roles: readonly Role[]) => { if (!p.roles.some((r) => roles.includes(r))) throw new AuthError(403, 'insufficient role'); };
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

export interface RouteDeps { db: Db; fieldKeys: KeyProvider; mode: string; settlement?: SettlementDeps; notifier?: Notifier; thresholds?: Thresholds }

export function registerRoutes(app: FastifyInstance, deps: RouteDeps): void {
  const { db } = deps;
  const route = <B extends z.ZodType | undefined>(def: Omit<RouteDef, 'body'> & { body?: B }, handler: (req: FastifyRequest, body: B extends z.ZodType ? z.infer<B> : undefined, p: Principal) => Promise<{ status?: number; data: unknown; replayed?: boolean; headers?: Record<string, string> }>) => {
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
        for (const [k, v] of Object.entries(out.headers ?? {})) reply.header(k, v);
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
    body: z.object({ beneficiaryId: z.uuid(), amount: moneyBody, sourceCountry: country, destinationCountry: country, rail: z.enum(RAILS as unknown as [string, ...string[]]).default('local_netting'),
      invoiceReference: z.string().regex(/^[A-Za-z0-9._/ -]{1,60}$/).optional(), invoiceAmount: z.string().regex(/^[1-9]\d{0,17}$/).optional() }) },
  async (req, body, p) => {
    const r = await createPayment(db, { principal: p, organisationId: p.organisationId ?? '', beneficiaryId: body.beneficiaryId,
      amount: money(BigInt(body.amount.amount), body.amount.currency as never), sourceCountry: body.sourceCountry, destinationCountry: body.destinationCountry,
      rail: body.rail as never, idempotencyKey: idemKey(req),
      ...(body.invoiceReference ? { invoice: { reference: body.invoiceReference.trim(), ...(body.invoiceAmount ? { amount: BigInt(body.invoiceAmount) } : {}) } } : {}) });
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
    // A payment waiting for funds tells its customer where to pay, and which reference to use.
    const funding = pay.state === 'AWAITING_FUNDS' && quote
      ? { partner: (await withTransaction(db, (tx) => tx.query<{ name: string }>('SELECT p.name FROM partner p JOIN quote q ON q.source_partner = p.adapter_key WHERE q.id = $1 LIMIT 1', [quote.id]), scopeFor(p))).rows[0]?.name ?? null, reference: paymentReference(pay.id), amount: quote.source }
      : null;
    return { data: { ...pay, quote, funding } };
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

  const listQ = page.extend({ state: z.string().max(400).optional(), from: z.coerce.date().optional(), to: z.coerce.date().optional() });
  const statesOf = (s?: string) => (s ? s.split(',') : undefined);
  const BUSINESS = ['business_maker', 'business_approver'] as const;
  const STAFF = ['mnada_operations', 'compliance_officer', 'partner_operator', 'administrator'] as const;

  route({ method: 'GET', path: '/v1/me', summary: 'Who am I, and which organisation', roles: [] }, async (_req, _b, p) => {
    const org = p.organisationId ? (await withTransaction(db, (tx) => tx.query<{ legal_name: string; kyb_status: string }>('SELECT legal_name, kyb_status FROM organisation WHERE id=$1', [p.organisationId]), scopeFor(p))).rows[0] : undefined;
    return { data: { userId: p.userId, roles: p.roles, organisationId: p.organisationId, organisation: org ? { name: org.legal_name, kybStatus: org.kyb_status } : null } };
  });
  route({ method: 'GET', path: '/v1/beneficiaries', summary: "The organisation's beneficiaries (never their account details)", roles: [...BUSINESS] },
  async (_req, _b, p) => ({ data: { items: await listBeneficiaries(db, p), nextCursor: null } }));
  route({ method: 'GET', path: '/v1/payments', summary: "The organisation's payments, newest first, cursor-paginated", roles: [...BUSINESS] },
  async (req, _b, p) => { const q = listQ.parse(req.query); return { data: await listPayments(db, p, { ...(statesOf(q.state) ? { states: statesOf(q.state)! } : {}), ...(q.limit ? { limit: q.limit } : {}), ...(q.cursor ? { cursor: q.cursor } : {}) }) }; });
  route({ method: 'GET', path: '/v1/payments/:id/events', summary: "A payment's history (states and times)", roles: [...BUSINESS] },
  async (req, _b, p) => ({ data: { items: await paymentTimeline(db, p, id.parse(req.params).id) } }));
  route({ method: 'POST', path: '/v1/payments/:id/requote', summary: 'Ask for a new quote after the old one expired (a fresh approval is then needed)', roles: ['business_maker'], write: true },
  async (req, _b, p) => {
    idemKey(req);
    if (!deps.settlement) throw Object.assign(new Error('not available'), { statusCode: 501 });
    const pay = await getPaymentAs(db, p, id.parse(req.params).id);
    if (pay.makerId !== p.userId) throw new AuthError(403, 'only the maker may ask for a new quote');
    if (pay.state !== 'EXPIRED') throw Object.assign(new Error(`payment is ${pay.state}, not expired`), { statusCode: 409 });
    await requote(deps.settlement, pay.id);
    return { data: await getPaymentAs(db, p, pay.id) };
  });

  route({ method: 'GET', path: '/v1/statements', summary: "The organisation's payments with amounts, fees and state; ?format=csv for a spreadsheet", roles: [...BUSINESS] },
  async (req, _b, p) => {
    const q = listQ.extend({ format: z.enum(['json', 'csv']).optional() }).parse(req.query);
    if (q.format === 'csv') {
      return { data: await statementCsv(db, p, { ...(q.from ? { from: q.from } : {}), ...(q.to ? { to: q.to } : {}) }), headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="mnada-statement.csv"', 'cache-control': 'no-store' } };
    }
    return { data: await listPayments(db, p, { ...(q.from ? { from: q.from } : {}), ...(q.to ? { to: q.to } : {}), ...(statesOf(q.state) ? { states: statesOf(q.state)! } : {}), ...(q.limit ? { limit: q.limit } : {}), ...(q.cursor ? { cursor: q.cursor } : {}) }) };
  });

  // ---- operations and compliance console
  route({ method: 'GET', path: '/v1/ops/summary', summary: 'Counts for the console home', roles: [...STAFF] }, async (_req, _b, p) => ({ data: await opsSummary(db, p) }));
  route({ method: 'GET', path: '/v1/ops/payments', summary: 'All payments, newest first (staff)', roles: [...STAFF] },
  async (req, _b, p) => { const q = listQ.parse(req.query); return { data: await listPayments(db, p, { staff: true, ...(statesOf(q.state) ? { states: statesOf(q.state)! } : {}), ...(q.limit ? { limit: q.limit } : {}), ...(q.cursor ? { cursor: q.cursor } : {}) }) }; });
  route({ method: 'GET', path: '/v1/ops/payments/:id', summary: 'One payment with its quote, transfers, exceptions and parties (staff)', roles: [...STAFF] },
  async (req, _b, p) => {
    const pid = id.parse(req.params).id;
    return { data: { ...(await paymentDetailForStaff(db, p, pid)), timeline: await paymentTimeline(db, p, pid, true) } };
  });
  const reason = z.object({ reason: z.string().min(5).max(500) });
  const complianceMove = (action: string, to: 'ON_HOLD' | 'REFUND_PENDING' | 'REJECTED' | 'RELEASE', summary: string) =>
    route({ method: 'POST', path: `/v1/compliance/payments/:id/${action}`, summary, roles: ['compliance_officer'], write: true, body: reason },
    async (req, body, p) => {
      const pid = id.parse(req.params).id; const cur = await getPaymentAs(db, p, pid);
      const target = to === 'RELEASE' ? cur.heldFrom : to;
      if (!target) throw Object.assign(new Error('this payment is not on hold'), { statusCode: 409 });
      const r = await transitionPaymentAs(db, p, { paymentId: pid, to: target, idempotencyKey: idemKey(req), reason: body.reason });
      return { data: r.value, replayed: r.replayed };
    });
  complianceMove('hold', 'ON_HOLD', 'Place a payment on hold');
  complianceMove('release', 'RELEASE', 'Release a held payment to where it was held from');
  complianceMove('refund', 'REFUND_PENDING', 'Send a held or expired payment that received funds to refund');
  complianceMove('reject', 'REJECTED', 'Reject a payment that has received no funds');

  route({ method: 'GET', path: '/v1/ops/organisations', summary: 'Organisations and their verification status', roles: ['mnada_operations', 'compliance_officer', 'administrator'] },
  async (_req, _b, p) => ({ data: { items: await listOrganisations(db, p), nextCursor: null } }));
  route({ method: 'GET', path: '/v1/ops/organisations/:id/memberships', summary: "An organisation's users and limits", roles: ['mnada_operations', 'compliance_officer', 'administrator'] },
  async (req, _b, p) => ({ data: { items: await listMemberships(db, p, id.parse(req.params).id) } }));
  route({ method: 'POST', path: '/v1/compliance/organisations/:id/screen', summary: 'Screen an organisation now', roles: ['compliance_officer'], write: true },
  async (req, _b, p) => {
    idemKey(req);
    if (!deps.settlement) throw Object.assign(new Error('not available'), { statusCode: 501 });
    const oid = id.parse(req.params).id;
    const org = (await withTransaction(db, (tx) => tx.query<{ legal_name: string; country: string }>('SELECT legal_name, country FROM organisation WHERE id=$1', [oid]), { kind: 'staff' })).rows[0];
    if (!org) throw new PaymentNotFoundError(oid);
    const outcome = await screenSubject(db, deps.settlement.screening, { subjectType: 'organisation', subjectId: oid, name: org.legal_name, country: org.country.trim() }, p.userId);
    return { data: { outcome } };
  });
  route({ method: 'POST', path: '/v1/compliance/organisations/:id/risk-tier', summary: 'Set an organisation risk tier', roles: ['compliance_officer'], write: true,
    body: z.object({ tier: z.enum(['low', 'medium', 'high', 'prohibited']), reason: z.string().min(5).max(500) }) },
  async (req, body, p) => { idemKey(req); return { data: await setRiskTier(db, p, id.parse(req.params).id, body.tier, body.reason) }; });
  route({ method: 'POST', path: '/v1/admin/memberships', summary: 'Grant a role (business roles need an organisation and per-currency limits)', roles: ['administrator'], write: true,
    body: z.object({ userId: z.string().min(1).max(200), organisationId: z.uuid().nullable(), role: z.enum(ROLES), paymentLimits: z.array(z.object({ amount: z.string().regex(/^\d+$/), currency: z.enum(CURRENCY_CODES as [string, ...string[]]) })).max(10).default([]) }) },
  async (req, body, p) => { idemKey(req); return { status: 201, data: { id: await addMembership(db, p, { userId: body.userId, organisationId: body.organisationId, role: body.role, paymentLimits: body.paymentLimits.map((l) => ({ amount: BigInt(l.amount), currency: l.currency as never })) }) } }; });
  route({ method: 'GET', path: '/v1/admin/pending', summary: 'Approvals, fees and partner accounts waiting for a second administrator', roles: ['administrator'] },
  async (_req, _b, p) => ({ data: await pendingConfirmations(db, p) }));
  route({ method: 'GET', path: '/v1/ops/netting-batches', summary: 'Netting batches and their residual transfers', roles: [...STAFF] },
  async (_req, _b, p) => ({ data: { items: await listBatches(db, p), nextCursor: null } }));
  if (deps.settlement) {
    const sd2 = deps.settlement;
    route({ method: 'POST', path: '/v1/ops/netting-batches/:id/accept-fx-move', summary: 'Accept a sharp currency move so a parked residual transfer can go ahead', roles: ['mnada_operations'], write: true, body: reason },
    async (req, body, p) => { idemKey(req); await approveResidualAfterFxMove(sd2, p, id.parse(req.params).id, body.reason); return { data: { status: 'accepted' } }; });
    route({ method: 'POST', path: '/v1/ops/netting-batches/:id/close-stablecoin-attempt', summary: 'Propose closing a stuck stablecoin attempt on the provider\'s written confirmation (step 1 of 2)', roles: ['mnada_operations'], write: true, body: z.object({ evidence: z.string().min(30).max(1000) }) },
    async (req, body, p) => { idemKey(req); return { status: 201, data: { id: await proposeAttemptClosure(db, p, id.parse(req.params).id, body.evidence), status: 'awaiting_confirmation' } }; });
    route({ method: 'POST', path: '/v1/admin/attempt-closures/:id/confirm', summary: 'Confirm closing a stuck stablecoin attempt (step 2 of 2, a different administrator; the provider is asked again first)', roles: ['administrator'], write: true },
    async (req, _b, p) => ({ data: { result: await confirmAttemptClosure(sd2, p, id.parse(req.params).id) } }));
    route({ method: 'POST', path: '/v1/ops/netting-batches/:id/auction', summary: 'Open a sealed-bid liquidity auction for a residual that has not been sent (needs the auction enabled and approved providers)', roles: ['mnada_operations'], write: true },
    async (req, _b, p) => { idemKey(req); return { status: 201, data: await openAuction(sd2, p, id.parse(req.params).id) }; });
  }
  route({ method: 'GET', path: '/v1/admin/attempt-closures', summary: 'Requests to close stuck stablecoin attempts', roles: ['administrator', 'mnada_operations'] },
  async () => ({ data: { items: await listClosures(db) } }));
  route({ method: 'GET', path: '/v1/ops/auctions', summary: 'Recent auctions (bid amounts stay hidden until the deadline)', roles: [...STAFF] },
  async () => ({ data: { items: (await db.query("SELECT a.id, a.batch_id, a.state, a.deadline, a.amount, a.creditor_currency, a.debtor_currency, a.winner_adapter, a.winning_debit, (SELECT count(*)::int FROM auction_bid b WHERE b.auction_id = a.id) AS bids FROM auction a ORDER BY a.created_at DESC LIMIT 50")).rows } }));
  route({ method: 'GET', path: '/v1/ops/stablecoin-attempts', summary: 'Recent stablecoin tries and how each ended', roles: [...STAFF] },
  async () => ({ data: { items: (await db.query("SELECT a.id, t.batch_id, a.seq, a.rail, a.adapter_key, a.token, a.outcome, a.reason, a.created_at, a.resolved_at FROM settlement_attempt a JOIN settlement_transfer t ON t.id = a.transfer_id ORDER BY a.created_at DESC LIMIT 50")).rows } }));
  route({ method: 'GET', path: '/v1/ops/auctions/:id', summary: 'An auction: bid amounts stay hidden until the deadline has passed', roles: [...STAFF] },
  async (req) => { const a = await getAuction(db, id.parse(req.params).id); if (!a) throw Object.assign(new Error('auction not found'), { statusCode: 404 }); return { data: a }; });
  route({ method: 'POST', path: '/v1/admin/stablecoin-settings', summary: 'Enter the stablecoin peg tolerance and confirm time (step 1 of 2)', roles: ['administrator'], write: true,
    body: z.object({ maxDepegBps: z.number().int().min(1).max(500), confirmSeconds: z.number().int().min(60).max(86_400), validFrom: z.coerce.date(), reason: z.string().min(10).max(500) }) },
  async (_req, body, p) => ({ status: 201, data: { id: await enterStablecoinSetting(db, p, body), status: 'awaiting_confirmation' } }));
  route({ method: 'POST', path: '/v1/admin/stablecoin-settings/:id/confirm', summary: 'Confirm stablecoin settings (step 2 of 2, a different administrator)', roles: ['administrator'], write: true },
  async (req, _b, p) => { await confirmStablecoinSetting(db, p, id.parse(req.params).id); return { data: { status: 'confirmed' } }; });
  route({ method: 'GET', path: '/v1/admin/config-changes', summary: 'Direct changes to configuration tables (route costs, pool minimums, partners, memberships, corridors, flags) and which are unacknowledged', roles: ['administrator', 'compliance_officer'] },
  async () => {
    const mark = Number((await db.query<{ m: string | null }>('SELECT max(up_to_change)::text AS m FROM config_change_ack')).rows[0]!.m ?? 0);
    const rows = (await db.query('SELECT id, at, table_name, operation, row_data_old, row_data_new, db_user, application, client_addr FROM config_change ORDER BY id DESC LIMIT 200')).rows;
    return { data: { acknowledgedUpTo: mark, items: rows.map((r) => ({ ...r, acknowledged: Number(r.id) <= mark })) } };
  });
  route({ method: 'POST', path: '/v1/admin/config-changes/acknowledge', summary: 'Record that the configuration changes so far were expected, with who asked for them and why', roles: ['administrator'], write: true, body: z.object({ note: z.string().min(10).max(500) }) },
  async (_req, body, p) => {
    const r = await withTransaction(db, async (tx) => {
      const max = Number((await tx.query<{ m: string | null }>('SELECT max(id)::text AS m FROM config_change')).rows[0]!.m ?? 0);
      if (max === 0) throw Object.assign(new Error('there are no configuration changes to acknowledge'), { statusCode: 409 });
      await tx.query('INSERT INTO config_change_ack (up_to_change, acknowledged_by, note) VALUES ($1,$2,$3)', [max, p.userId, body.note]);
      await appendAudit(tx, { actorId: p.userId, actorRole: 'administrator', action: 'config_changes.acknowledged', entityType: 'config_change', entityId: String(max), payload: { upTo: max, note: body.note } });
      return max;
    }, { kind: 'staff' });
    return { data: { acknowledgedUpTo: r } };
  });
  // ---- advisory intelligence (decision 0019): explain, rank, forecast, flag. None of these changes anything.
  route({ method: 'GET', path: '/v1/payments/:id/explain', summary: 'Where this payment is, why, who has to act and about how long it takes, in plain words (advisory)', roles: [] },
  async (req, _b, p) => ({ data: await explainForPayment(db, p, id.parse(req.params).id) }));
  route({ method: 'GET', path: '/v1/ops/insights/payments/:id', summary: 'The monitoring score for a payment with its signals and inputs (advisory: flags a person, never blocks)', roles: ['mnada_operations', 'compliance_officer', 'administrator'] },
  async (req, _b, p) => ({ data: await monitoringFor(db, p, id.parse(req.params).id) }));
  route({ method: 'POST', path: '/v1/ops/insights/payments/:id/feedback', summary: 'Record whether a flag (or an audit-sample payment) was useful, with a note: this is how the flags are measured', roles: ['mnada_operations', 'compliance_officer'], write: true,
    body: z.object({ verdict: z.enum(['useful', 'not_useful']), note: z.string().min(5).max(500) }) },
  async (req, body, p) => ({ status: 201, data: await recordFeedback(db, p, id.parse(req.params).id, body.verdict, body.note) }));
  route({ method: 'GET', path: '/v1/ops/insights/quality', summary: 'How good the flags have been, from reviewers\' verdicts and the audit sample, with a suggested threshold (advice; a person changes the setting)', roles: ['mnada_operations', 'compliance_officer', 'administrator'] },
  async (_req, _b, p) => ({ data: await qualityReport(db, p) }));
  route({ method: 'GET', path: '/v1/ops/insights/exceptions', summary: 'Open exceptions ranked, with the closest earlier cases and the runbook (advisory: a person decides and closes)', roles: [...STAFF] },
  async (_req, _b, p) => ({ data: { items: await triageQueue(db, p) } }));
  route({ method: 'GET', path: '/v1/ops/insights/forecast', summary: 'Expected flows, offset and liquidity advice, with how accurate the method has been (advisory)', roles: ['mnada_operations', 'partner_operator', 'administrator'] },
  async (_req, _b, p) => ({ data: await forecastQueue(db, p) }));
  route({ method: 'GET', path: '/v1/ops/ledger/as-of', summary: 'What the books said at a past moment (rebuilt from the append-only journals; not a database recovery)', roles: [...STAFF] },
  async (req) => {
    const q = z.object({ at: z.iso.datetime() }).parse(req.query); const at = new Date(q.at);
    if (at.getTime() > Date.now() + 1000) throw Object.assign(new Error('the books can be read as of a past moment, not a future one'), { statusCode: 400 });
    const rows = await balancesAsOf(db, at);
    return { data: { at: at.toISOString(), accounts: rows.map((r) => ({ code: r.code, currency: r.currency, kind: r.kind, balance: r.balance.toString() })) } };
  });
  route({ method: 'GET', path: '/v1/ops/stablecoin-settings', summary: 'The stablecoin tolerances in force, and where they come from', roles: [...STAFF] },
  async () => ({ data: await stablecoinLimits({ db, ...(deps.settlement ?? {}) }) }));
  route({ method: 'POST', path: '/v1/admin/liquidity-providers', summary: 'Enter approval of a liquidity provider for a currency pair (step 1 of 2)', roles: ['administrator'], write: true,
    body: z.object({ adapterKey: z.string().regex(/^[a-z0-9-]{1,64}$/), debtorCurrency: z.enum(CURRENCY_CODES as [string, ...string[]]), creditorCurrency: z.enum(CURRENCY_CODES as [string, ...string[]]), reference: z.string().min(1), evidenceFile: z.string().min(1), validFrom: z.coerce.date(), validTo: z.coerce.date() }) },
  async (_req, body, p) => ({ status: 201, data: { id: await enterProviderApproval(db, p, { ...body, debtorCurrency: body.debtorCurrency as never, creditorCurrency: body.creditorCurrency as never }), status: 'awaiting_confirmation' } }));
  route({ method: 'POST', path: '/v1/admin/liquidity-providers/:id/confirm', summary: 'Confirm a liquidity provider approval (step 2 of 2, a different administrator)', roles: ['administrator'], write: true },
  async (req, _b, p) => { await confirmProviderApproval(db, p, id.parse(req.params).id); return { data: { status: 'confirmed' } }; });
  route({ method: 'POST', path: '/v1/admin/liquidity-providers/:id/revoke', summary: 'Revoke a liquidity provider approval at once', roles: ['administrator', 'compliance_officer'], write: true, body: reason },
  async (req, body, p) => { await revokeProviderApproval(db, p, id.parse(req.params).id, body.reason); return { data: { status: 'revoked' } }; });
  void countsByState;

  // ---- operating the system: alerts, integrity, readiness
  route({ method: 'GET', path: '/v1/ops/alerts', summary: 'Active alerts, and the most recent resolved ones', roles: [...STAFF] }, async (_req, _b, p) => {
    requireRole2(p, STAFF);
    const rows = await withTransaction(db, async (tx) => ({
      active: (await tx.query("SELECT key, severity, title, detail, runbook, first_seen, last_seen FROM alert_event WHERE resolved_at IS NULL ORDER BY (severity = 'critical') DESC, first_seen")).rows,
      recent: (await tx.query('SELECT key, severity, title, runbook, first_seen, resolved_at FROM alert_event WHERE resolved_at IS NOT NULL ORDER BY resolved_at DESC LIMIT 30')).rows }), { kind: 'staff' });
    return { data: rows };
  });
  route({ method: 'POST', path: '/v1/ops/alerts/refresh', summary: 'Evaluate the alert rules now', roles: ['mnada_operations', 'administrator'], write: true }, async (req) => {
    idemKey(req);
    return { data: await syncAlerts(db, deps.notifier ?? new LogNotifier(), new Date(), deps.thresholds ?? DEFAULT_THRESHOLDS) };
  });
  route({ method: 'GET', path: '/v1/ops/integrity', summary: 'The latest integrity check', roles: [...STAFF] }, async (_req, _b, p) => {
    requireRole2(p, STAFF);
    return { data: (await withTransaction(db, (tx) => tx.query('SELECT at, ok, checks, duration_ms FROM integrity_run ORDER BY at DESC LIMIT 1'), { kind: 'staff' })).rows[0] ?? null };
  });
  route({ method: 'POST', path: '/v1/ops/integrity/run', summary: 'Run the integrity check now', roles: ['mnada_operations', 'administrator'], write: true }, async (req) => {
    idemKey(req);
    const r = await runIntegrity(db); await recordIntegrity(db, r);
    return { data: r };
  });
  route({ method: 'GET', path: '/v1/ops/readiness', summary: 'The go-live checklist, computed from facts', roles: [...STAFF] }, async (_req, _b, p) => {
    requireRole2(p, STAFF);
    return { data: await readinessReport(db, { alertNotifierConfigured: !!deps.notifier && !(deps.notifier instanceof LogNotifier), mode: deps.mode }) };
  });
  route({ method: 'GET', path: '/v1/admin/evidence', summary: 'Recorded go-live evidence (references and hashes, never the documents)', roles: ['administrator'] }, async (_req, _b, p) => {
    requireRole2(p, ['administrator']);
    return { data: { items: (await withTransaction(db, (tx) => tx.query('SELECT id, kind, scope, reference, sha256, signer, valid_until, entered_by, confirmed_by FROM readiness_evidence ORDER BY created_at DESC LIMIT 200'), { kind: 'staff' })).rows } };
  });
  route({ method: 'POST', path: '/v1/admin/evidence', summary: 'Record where a signed document is kept (step 1 of 2)', roles: ['administrator'], write: true,
    body: z.object({ kind: z.enum(['legal_opinion', 'partner_agreement', 'signoff_legal', 'signoff_compliance', 'signoff_technical', 'pentest_report', 'data_location_decision', 'screening_provider_decision', 'incident_contacts']),
      scope: z.string().max(100).optional(), reference: z.string().min(3).max(500), sha256: z.string().regex(/^[0-9a-f]{64}$/), summary: z.string().max(500).optional(), signer: z.string().min(1).max(200), validUntil: z.iso.date().optional() }) },
  async (req, body, p) => { idemKey(req); return { status: 201, data: { id: await enterEvidence(db, p, body), status: 'awaiting_confirmation' } }; });
  route({ method: 'POST', path: '/v1/admin/evidence/:id/confirm', summary: 'Confirm recorded evidence (step 2 of 2, a different administrator)', roles: ['administrator'], write: true },
  async (req, _b, p) => { idemKey(req); await confirmEvidence(db, p, id.parse(req.params).id); return { data: { status: 'confirmed' } }; });
  if (deps.settlement) {
    const sd3 = deps.settlement;
    route({ method: 'POST', path: '/v1/ops/payments/:id/declare-payout-failed', summary: 'Declare an unknown payout failed, with written evidence that the partner did not pay it (leads to a refund)', roles: ['mnada_operations'], write: true,
      body: z.object({ evidence: z.string().min(10).max(1000) }) },
    async (req, body, p) => { idemKey(req); await opsDeclareUnknownPayoutFailed(sd3, p, id.parse(req.params).id, body.evidence); return { data: { status: 'declared_failed' } }; });
  }

  // Partner webhooks are authenticated by their signature, not by a user token. The raw bytes are what is signed.
  if (deps.settlement) {
    const settlement = deps.settlement;
    void app.register(async (hooks) => {
      hooks.removeContentTypeParser('application/json');   // this route needs the exact bytes the partner signed, not parsed JSON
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
