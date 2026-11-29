import { type CryptoKey, SignJWT, generateKeyPair } from 'jose';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money } from '@mnada/shared';
import { buildApp } from './app.js';
import { createBeneficiary } from './beneficiaries.js';
import { csvCell, STATEMENT_HEADER } from './queries.js';
import { TEST_DB_URL } from './test-db.js';
import { createFlowHarness } from './test-flows.js';
import { fxSim, makeWorld, type World } from './test-fixtures.js';
import { advanceUntilStable, type SettlementDeps } from './settlement.js';
import { approvePayment, createPayment, getPayment, transitionPaymentAs } from './payments.js';

const config = { MNADA_MODE: 'simulator' as const, OIDC_ISSUER: 'https://idp.example.test', OIDC_AUDIENCE: 'mnada', LOG_LEVEL: 'silent' as const };

describe.skipIf(!TEST_DB_URL)('console and portal API', () => {
  let h: Awaited<ReturnType<typeof createFlowHarness>>; let app: FastifyInstance; let priv: CryptoKey; let other: World; let offset = 0; let d: SettlementDeps;
  beforeAll(async () => {
    h = await createFlowHarness();
    const kp = (await generateKeyPair('RS256')) as { privateKey: CryptoKey; publicKey: CryptoKey }; priv = kp.privateKey;
    d = { ...h.d, clock: () => new Date(Date.now() + offset) };
    app = buildApp({ config, db: h.db, keys: kp.publicKey, fieldKeys: h.w.keys, settlement: d });
    other = await makeWorld(h.db);
  });
  afterAll(async () => { await app.close(); h.restoreRates(); await h.drop(); });

  const token = (sub: string, roles: string[], org?: string, mfa = true) => new SignJWT({ roles, ...(org ? { org } : {}), ...(mfa ? { amr: ['pwd', 'mfa'] } : {}) }).setProtectedHeader({ alg: 'RS256' })
    .setSubject(sub).setIssuer(config.OIDC_ISSUER).setAudience('mnada').setExpirationTime('5m').sign(priv);
  const call = async (method: 'GET' | 'POST', url: string, tok: string, body?: unknown, key?: string) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${tok}`, ...(key ? { 'idempotency-key': key } : {}) }, ...(body !== undefined ? { payload: body as object } : {}) });
  const maker = (w = h.w) => token(w.maker.userId, ['business_maker'], w.orgId);
  const approver = (w = h.w) => token(w.approver.userId, ['business_approver'], w.orgId);
  const compliance = () => token('compliance-1', ['compliance_officer']);
  const ops = () => token('ops-1', ['mnada_operations']);
  const admin = () => token('admin-1', ['administrator']);
  let k = 0; const key = () => `k${++k}`;

  it('me: a business user sees their organisation; staff see their roles', async () => {
    const m = (await call('GET', '/v1/me', await maker())).json();
    expect(m).toMatchObject({ userId: h.w.maker.userId, roles: ['business_maker'], organisation: { kybStatus: 'verified' } });
    expect(m.organisation.name).toMatch(/Acme Trading/);
    expect((await call('GET', '/v1/me', await ops())).json()).toMatchObject({ roles: ['mnada_operations'], organisation: null });
  });

  it('beneficiaries are listed without account details, and only for the organisation', async () => {
    await createBeneficiary(h.db, h.w.keys, h.w.maker, { organisationId: h.w.orgId, name: 'Kampala Traders', country: 'UG', payoutMethod: 'mobile_money', accountDetails: { msisdn: '+256700000001' } });
    const mine = await call('GET', '/v1/beneficiaries', await maker());
    expect(mine.json().items.map((b: { name: string }) => b.name).sort()).toEqual(['Kampala Traders', 'Nairobi Supplies Ltd']);
    expect(mine.body).not.toContain('256700000001'); expect(mine.body).not.toContain('0011223344');
    expect((await call('GET', '/v1/beneficiaries', await maker(other))).json().items).toHaveLength(1);
    expect((await call('GET', '/v1/beneficiaries', await ops())).statusCode).toBe(403);
  });

  it('payments list: own organisation only, filterable by state, cursor-paginated', async () => {
    const a = await h.pay('ugke', 10_000_000n); await h.pay('ugke', 10_000_000n); await h.pay('keug', 45_000_000n);
    const all = (await call('GET', '/v1/payments?limit=2', await maker())).json();
    expect(all.items).toHaveLength(2); expect(all.nextCursor).toBeTruthy();
    const next = (await call('GET', `/v1/payments?limit=2&cursor=${all.nextCursor}`, await maker())).json();
    expect(next.items.every((i: { paymentId: string }) => !all.items.some((j: { paymentId: string }) => j.paymentId === i.paymentId))).toBe(true);
    expect((await call('GET', '/v1/payments?state=PAID', await maker())).json().items.length).toBe(3);
    expect((await call('GET', '/v1/payments?state=QUOTED,DRAFT', await maker())).json().items).toEqual([]);
    expect((await call('GET', '/v1/payments', await maker(other))).json().items).toEqual([]);
    expect((await call('GET', '/v1/payments?cursor=garbage', await maker())).statusCode).toBe(400);
    expect(a.id).toBeDefined();
  });

  it('the customer timeline shows states and times only; staff also see who acted and why', async () => {
    const p = await h.pay('ugke', 10_000_000n);
    const mine = (await call('GET', `/v1/payments/${p.id}/events`, await maker())).json().items as Array<Record<string, unknown>>;
    expect(mine.map((e) => e.to)).toEqual(['DRAFT', 'SUBMITTED', 'SCREENING', 'QUOTED', 'APPROVED', 'AWAITING_FUNDS', 'FUNDED', 'RESERVED', 'PAYOUT_INSTRUCTED', 'PAID']);
    expect(mine.every((e) => !('by' in e) && !('reason' in e))).toBe(true);
    expect(JSON.stringify(mine)).not.toContain(h.w.maker.userId);
    expect((await call('GET', `/v1/payments/${p.id}/events`, await maker(other))).statusCode).toBe(404);
    const staff = (await call('GET', `/v1/ops/payments/${p.id}`, await ops())).json();
    expect(staff.timeline.at(-1)).toMatchObject({ to: 'PAID', by: 'mnada_operations' });
    expect(staff.timeline.some((e: { reason?: string }) => e.reason === 'liquidity reserved')).toBe(true);
    expect(staff.transfers.map((t: { kind: string }) => t.kind).sort()).toEqual(['collection', 'payout']);
    expect(staff.quote).toMatchObject({ fee_amount: '35000', dest_amount: '99650000', rate_text: '0.1' });
    expect(staff.organisation.legal_name).toMatch(/Acme/);
    expect((await call('GET', `/v1/ops/payments/${p.id}`, await maker())).statusCode).toBe(403);
  });

  describe('CSV statements', () => {
    it('exact decimal amounts derived from minor units, a stable header, a spreadsheet-safe cell for hostile names', async () => {
      await createBeneficiary(h.db, h.w.keys, h.w.maker, { organisationId: h.w.orgId, name: '=HYPERLINK("http://evil.example","pay")', country: 'KE', payoutMethod: 'bank', accountDetails: { account_number: '9' } });
      const r = await call('GET', '/v1/statements?format=csv', await maker());
      expect(r.statusCode).toBe(200);
      expect(r.headers['content-type']).toMatch(/^text\/csv/); expect(r.headers['content-disposition']).toContain('attachment');
      const lines = r.body.trim().split('\r\n');
      expect(lines[0]).toBe(STATEMENT_HEADER.join(','));
      expect(lines.length).toBeGreaterThan(4);
      const ugke = lines.find((l) => l.includes(',PAID,') && l.includes(',UGX,'))!.split(',');
      // amount_paid, currency, fee, amount_received, currency, rate, then the same three in minor units
      expect(ugke.slice(5, 14)).toEqual(['10000000', 'UGX', '35000', '996500.00', 'KES', '0.1', '10000000', '35000', '99650000']);
      const keug = lines.find((l) => l.includes(',KES,') && l.includes('450000.00'))!;
      expect(keug).toContain('450000.00,KES,1575.00,'); // KES 45,000,000 minor = 450,000.00; fee 157,500 minor = 1,575.00
      expect(r.body).not.toMatch(/(^|,)=HYPERLINK/);        // nothing starts a formula
    });
    it('csvCell neutralises formula starters and quotes what needs quoting', () => {
      expect(csvCell('=1+1')).toBe("'=1+1"); expect(csvCell('+44')).toBe("'+44"); expect(csvCell('-2')).toBe("'-2"); expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
      expect(csvCell('a,b')).toBe('"a,b"'); expect(csvCell('say "hi"')).toBe('"say ""hi"""'); expect(csvCell('line\nbreak')).toBe('"line\nbreak"');
      expect(csvCell(null)).toBe(''); expect(csvCell('plain')).toBe('plain');
    });
    it('is limited to the organisation, to a date range, and to business users', async () => {
      expect((await call('GET', '/v1/statements?format=csv', await maker(other))).body.trim().split('\r\n')).toHaveLength(1);        // header only
      const future = new Date(Date.now() + 86_400_000).toISOString();
      expect((await call('GET', `/v1/statements?format=csv&from=${future}`, await maker())).body.trim().split('\r\n')).toHaveLength(1);
      expect((await call('GET', '/v1/statements?format=csv', await ops())).statusCode).toBe(403);
    });
  });

  describe('compliance actions', () => {
    const draftToApproved = async () => {
      const p = (await createPayment(h.db, { principal: h.w.maker, organisationId: h.w.orgId, beneficiaryId: h.w.beneficiaryId, amount: money(10_000_000n, 'UGX'), sourceCountry: 'UG', destinationCountry: 'KE', rail: 'local_netting', idempotencyKey: key() })).value;
      await transitionPaymentAs(h.db, h.w.maker, { paymentId: p.id, to: 'SUBMITTED', idempotencyKey: key() });
      await advanceUntilStable(d, p.id);
      return p;
    };
    it('hold and release return to where the hold began; a reason is required; only compliance may act', async () => {
      const p = await draftToApproved();
      expect((await call('POST', `/v1/compliance/payments/${p.id}/hold`, await ops(), { reason: 'looks odd to me' }, key())).statusCode).toBe(403);
      expect((await call('POST', `/v1/compliance/payments/${p.id}/hold`, await compliance(), { reason: 'x' }, key())).statusCode).toBe(400);
      const held = await call('POST', `/v1/compliance/payments/${p.id}/hold`, await compliance(), { reason: 'invoice reused on another payment' }, key());
      expect(held.json()).toMatchObject({ state: 'ON_HOLD', heldFrom: 'QUOTED' });
      expect((await call('POST', `/v1/payments/${p.id}/approve`, await approver(), undefined, key())).statusCode).not.toBe(200);   // a held payment cannot be approved
      const released = await call('POST', `/v1/compliance/payments/${p.id}/release`, await compliance(), { reason: 'invoice checked, genuine' }, key());
      expect(released.json().state).toBe('QUOTED');
      const staff = (await call('GET', `/v1/ops/payments/${p.id}`, await ops())).json();
      expect(staff.timeline.filter((e: { to: string }) => e.to === 'ON_HOLD' || e.to === 'QUOTED').map((e: { reason?: string }) => e.reason)).toEqual(expect.arrayContaining(['invoice reused on another payment', 'invoice checked, genuine']));
      expect((await call('POST', `/v1/compliance/payments/${p.id}/release`, await compliance(), { reason: 'not on hold anymore' }, key())).statusCode).toBe(409);
    });
    it('a payment that received no funds can be rejected; one that did must be refunded instead', async () => {
      const p = await draftToApproved();
      expect((await call('POST', `/v1/compliance/payments/${p.id}/reject`, await compliance(), { reason: 'customer withdrew' }, key())).json().state).toBe('REJECTED');
      const q = await draftToApproved(); await approvePayment(h.db, h.w.approver, { paymentId: q.id, idempotencyKey: key() });
      await advanceUntilStable(d, q.id);
      h.ug.buyerPays(h.ug.refFor(`collection:${q.id}`)!, money(9_000_000n, 'UGX')); await h.deliver(h.ug);          // wrong amount: held with funds received
      expect((await getPayment(h.db, q.id)).state).toBe('ON_HOLD');
      expect((await call('POST', `/v1/compliance/payments/${q.id}/reject`, await compliance(), { reason: 'cannot just reject it' }, key())).statusCode).toBe(409);
      expect((await call('POST', `/v1/compliance/payments/${q.id}/refund`, await compliance(), { reason: 'wrong amount received' }, key())).json().state).toBe('REFUND_PENDING');
    });
    it('a replayed action does nothing new', async () => {
      const p = await draftToApproved(); const kk = key();
      const a = await call('POST', `/v1/compliance/payments/${p.id}/hold`, await compliance(), { reason: 'routine review' }, kk);
      const b = await call('POST', `/v1/compliance/payments/${p.id}/hold`, await compliance(), { reason: 'routine review' }, kk);
      expect(b.headers['idempotent-replayed']).toBe('true'); expect(b.json().version).toBe(a.json().version);
    });
  });

  it('a refused quote is a clear answer, not a server error', async () => {
    const p = (await createPayment(h.db, { principal: h.w.maker, organisationId: h.w.orgId, beneficiaryId: h.w.beneficiaryId, amount: money(10_000_000n, 'UGX'), sourceCountry: 'UG', destinationCountry: 'KE', rail: 'local_netting', idempotencyKey: key() })).value;
    await transitionPaymentAs(h.db, h.w.maker, { paymentId: p.id, to: 'SUBMITTED', idempotencyKey: key() });
    fxSim.setDown(true);
    try {
      await advanceUntilStable(d, p.id);                                              // screening passes; the quote is refused, so it waits in SCREENING
      expect((await getPayment(h.db, p.id)).state).toBe('SCREENING');
    } finally { fxSim.setDown(false); }
    const { QuoteRefusedError } = await import('./quotes.js'); const { toApiError } = await import('./errors.js');
    expect(toApiError(new QuoteRefusedError('fx_unavailable', 'FX provider unavailable'))).toMatchObject({ status: 503, code: 'quote_refused', details: { reason: 'fx_unavailable' } });
    expect(toApiError(new QuoteRefusedError('amount_too_small', 'small'))).toMatchObject({ status: 422 });
    await advanceUntilStable(d, p.id);
  });

  describe('requote after expiry', () => {
    it('the maker can ask again; the old approval does not carry over', async () => {
      const p = (await createPayment(h.db, { principal: h.w.maker, organisationId: h.w.orgId, beneficiaryId: h.w.beneficiaryId, amount: money(10_000_000n, 'UGX'), sourceCountry: 'UG', destinationCountry: 'KE', rail: 'local_netting', idempotencyKey: key() })).value;
      await transitionPaymentAs(h.db, h.w.maker, { paymentId: p.id, to: 'SUBMITTED', idempotencyKey: key() });
      await advanceUntilStable(d, p.id);
      expect((await call('POST', `/v1/payments/${p.id}/requote`, await maker(), undefined, key())).statusCode).toBe(409);   // not expired yet
      offset = 10 * 60_000; h.ug.clock = d.clock!; h.ke.clock = d.clock!; fxSim.clock = d.clock!;
      try {
        await advanceUntilStable(d, p.id);
        expect((await getPayment(h.db, p.id)).state).toBe('EXPIRED');
        expect((await call('POST', `/v1/payments/${p.id}/requote`, await approver(), undefined, key())).statusCode).toBe(403);
        const r = await call('POST', `/v1/payments/${p.id}/requote`, await maker(), undefined, key());
        expect(r.statusCode).toBe(200); expect(r.json()).toMatchObject({ state: 'QUOTED', approverId: null });
      } finally { offset = 0; fxSim.clock = () => new Date(); h.ug.clock = () => new Date(); h.ke.clock = () => new Date(); }
    });
  });

  describe('administration', () => {
    it('memberships: administrators grant roles with per-currency limits; nobody else can', async () => {
      const body = { userId: 'new-maker', organisationId: other.orgId, role: 'business_maker', paymentLimits: [{ amount: '500000', currency: 'UGX' }, { amount: '900', currency: 'KES' }] };
      expect((await call('POST', '/v1/admin/memberships', await ops(), body, key())).statusCode).toBe(403);
      expect((await call('POST', '/v1/admin/memberships', await admin(), { ...body, organisationId: null }, key())).statusCode).toBe(422);   // a business role needs an organisation
      expect((await call('POST', '/v1/admin/memberships', await admin(), { ...body, paymentLimits: [{ amount: '1.5', currency: 'UGX' }] }, key())).statusCode).toBe(400);   // no decimals
      expect((await call('POST', '/v1/admin/memberships', await admin(), body, key())).statusCode).toBe(201);
      const list = (await call('GET', `/v1/ops/organisations/${other.orgId}/memberships`, await ops())).json().items;
      expect(list.find((m: { userId: string }) => m.userId === 'new-maker').limits).toEqual([{ currency: 'KES', amount: '900' }, { currency: 'UGX', amount: '500000' }]);
    });
    it('compliance screens an organisation and sets its risk tier; the pending list shows what needs a second administrator', async () => {
      expect((await call('POST', `/v1/compliance/organisations/${other.orgId}/screen`, await compliance(), undefined, key())).json()).toEqual({ outcome: 'clear' });
      expect((await call('POST', `/v1/compliance/organisations/${other.orgId}/risk-tier`, await compliance(), { tier: 'high', reason: 'new customer, large volumes' }, key())).json().riskTier).toBe('high');
      await call('POST', '/v1/admin/fees', await token('admin-a', ['administrator']), { bps: 20, sourceCountry: 'KE', destinationCountry: 'RW', validFrom: new Date().toISOString() }, key());
      const pending = (await call('GET', '/v1/admin/pending', await admin())).json();
      expect(pending.fees.length).toBeGreaterThan(0);
      expect(JSON.stringify(pending)).not.toMatch(/account_number|SETTLE/);                 // partner account details are never listed
      expect((await call('GET', '/v1/admin/pending', await ops())).statusCode).toBe(403);
    });
    it('the console summary and batch list work for staff and are closed to customers', async () => {
      await h.net(); await h.settleAll();
      const s = (await call('GET', '/v1/ops/summary', await ops())).json();
      expect(s.payments.PAID).toBeGreaterThan(0);
      const b = (await call('GET', '/v1/ops/netting-batches', await ops())).json().items;
      expect(b[0]).toMatchObject({ state: 'settled', itemCount: expect.any(Number), partnerA: 'sim-bank-ke' });
      expect(typeof b[0].residual).toBe('string');
      expect((await call('GET', '/v1/ops/summary', await maker())).statusCode).toBe(403);
      expect((await call('GET', '/v1/ops/netting-batches', await maker())).statusCode).toBe(403);
    });
  });
});
