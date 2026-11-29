import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IllegalTransitionError } from '@mnada/domain';
import { money } from '@mnada/shared';
import { enterApproval, confirmApproval, revokeApproval } from './approvals.js';
import { AuthError } from './auth.js';
import { createBeneficiary, getBeneficiary, revealAccountDetails } from './beneficiaries.js';
import { decryptJson } from './crypto.js';
import { withTransaction } from './db.js';
import { createPool, createAccount, postJournal, reserve } from './ledger.js';
import { addMembership, getOrganisation, setKybStatus, setRiskTier } from './organisations.js';
import {
  approvePayment, createPayment, getPayment, getPaymentAs, LimitExceededError, MakerCheckerError, PaymentNotFoundError, PolicyDeniedError,
  transitionPayment, transitionPaymentAs, type PaymentView,
} from './payments.js';
import { recordAiRiskFlag, recordManualReview, screenSubject } from './screening.js';
import { createTestDb, TEST_DB_URL } from './test-db.js';
import { admin1, admin2, compliance, fundIt, makeWorld, ops, partnerOp, principal, quoteIt, seedOnce, uniq, type World } from './test-fixtures.js';

const sys = { id: 'system', role: 'mnada_operations' };

describe.skipIf(!TEST_DB_URL)('M2: organisations, verification, maker-checker, policy, tenancy', () => {
  let db: pg.Pool; let drop: () => Promise<void>; let w: World; let other: World;
  beforeAll(async () => {
    ({ pool: db, drop } = await createTestDb());
    await seedOnce(db);
    w = await makeWorld(db);
    other = await makeWorld(db);
  });
  afterAll(async () => { await drop(); });

  const req = (world: World, amount = 1000n, over: Record<string, unknown> = {}) => ({
    principal: world.maker, organisationId: world.orgId, beneficiaryId: world.beneficiaryId, amount: money(amount, 'UGX'),
    sourceCountry: 'UG', destinationCountry: 'KE', rail: 'local_netting' as const, idempotencyKey: uniq('c'), ...over });
  const mk = async (world = w, amount = 1000n) => (await createPayment(db, req(world, amount))).value;
  // Moves a payment the way the real system does: quotes go through the quote service, and funds are recorded before FUNDED.
  const step = async (p: PaymentView, to: Parameters<typeof transitionPayment>[1]['to'], now?: Date): Promise<PaymentView> => {
    if (to === 'QUOTED') { await quoteIt(db, p.id, now); return getPayment(db, p.id); }
    if (to === 'FUNDED') await fundIt(db, p.id);
    return transitionPayment(db, { paymentId: p.id, to, actor: sys, idempotencyKey: uniq('t'), ...(now ? { now } : {}) }).then((r) => r.value);
  };
  const toQuoted = async (world = w) => { let p = await mk(world); for (const s of ['SUBMITTED', 'SCREENING', 'QUOTED'] as const) p = await step(p, s); return p; };

  describe('R5: unverified businesses cannot pay', () => {
    it('an unverified organisation can draft but cannot submit', async () => {
      const u = await makeWorld(db, { verify: false });
      const p = (await createPayment(db, req(u))).value;
      expect(p.state).toBe('DRAFT');
      await expect(step(p, 'SUBMITTED')).rejects.toThrow(/R5: organisation is not verified/);
    });
    it('clear screening alone is not verification: KYB must be completed too', async () => {
      const u = await makeWorld(db, { verify: false });
      await screenSubject(db, u.screening, { subjectType: 'organisation', subjectId: u.orgId, name: 'Clean Co', country: 'UG' });
      expect((await getOrganisation(db, ops, u.orgId))?.screeningStatus).toBe('clear');
      const p = (await createPayment(db, req(u))).value;
      await expect(step(p, 'SUBMITTED')).rejects.toThrow(/R5: organisation/);
      await setKybStatus(db, compliance, u.orgId, 'in_review', 'x');
      await expect(step(p, 'SUBMITTED')).rejects.toThrow(/R5: organisation/);
    });
    it('a verified organisation suspended by compliance cannot move further payments', async () => {
      const u = await makeWorld(db);
      const p = (await createPayment(db, req(u))).value;
      await setKybStatus(db, compliance, u.orgId, 'suspended', 'periodic review');
      await expect(step(p, 'SUBMITTED')).rejects.toThrow(/R5: organisation/);
      await setKybStatus(db, compliance, u.orgId, 'verified', 'review passed');
      expect((await step(p, 'SUBMITTED')).state).toBe('SUBMITTED');
    });
    it('cannot be verified without a clear screening result', async () => {
      const u = await makeWorld(db, { verify: false });
      await setKybStatus(db, compliance, u.orgId, 'in_review', 'x');
      await expect(setKybStatus(db, compliance, u.orgId, 'verified', 'x')).rejects.toThrow(/R5/);
      await screenSubject(db, u.screening, { subjectType: 'organisation', subjectId: u.orgId, name: '[REVIEW] Co', country: 'UG' });
      await expect(setKybStatus(db, compliance, u.orgId, 'verified', 'x')).rejects.toThrow(/R5/);
    });
    it('KYB follows its own state machine and only compliance may change it', async () => {
      const u = await makeWorld(db, { verify: false });
      await expect(setKybStatus(db, compliance, u.orgId, 'verified', 'skip')).rejects.toThrow(/illegal KYB transition/);
      await expect(setKybStatus(db, ops, u.orgId, 'in_review', 'x')).rejects.toBeInstanceOf(AuthError);
      await expect(setKybStatus(db, u.maker, u.orgId, 'in_review', 'x')).rejects.toBeInstanceOf(AuthError);
    });
    it('a screening hit after verification suspends the organisation and nothing reaches a quote', async () => {
      const u = await makeWorld(db);
      const p = (await createPayment(db, req(u))).value;
      await step(p, 'SUBMITTED'); await step(p, 'SCREENING');
      await screenSubject(db, u.screening, { subjectType: 'organisation', subjectId: u.orgId, name: '[SANCTIONED] Co', country: 'UG' });
      expect((await getOrganisation(db, ops, u.orgId))?.kybStatus).toBe('suspended');
      await expect(step(p, 'QUOTED')).rejects.toThrow(/R5: organisation/);
    });
    it('a prohibited risk tier blocks even a verified organisation', async () => {
      const u = await makeWorld(db);
      await setRiskTier(db, compliance, u.orgId, 'prohibited', 'adverse media');
      const p = (await createPayment(db, req(u)).catch((e: unknown) => e)) as { value?: PaymentView } | Error;
      expect(p).toBeInstanceOf(PolicyDeniedError);
    });
    it('a beneficiary that is not clear blocks the quote; a provider timeout counts as not clear', async () => {
      const u = await makeWorld(db);
      const ben = await createBeneficiary(db, u.keys, u.maker, { organisationId: u.orgId, name: 'Risky Ltd', country: 'KE', payoutMethod: 'bank', accountDetails: { account_number: '1' } });
      const p = (await createPayment(db, req(u, 1000n, { beneficiaryId: ben.id }))).value;
      await step(p, 'SUBMITTED'); await step(p, 'SCREENING');
      await expect(step(p, 'QUOTED')).rejects.toThrow(/R5: beneficiary/); // still pending
      u.screening.forceNext('timeout');
      expect(await screenSubject(db, u.screening, { subjectType: 'beneficiary', subjectId: ben.id, name: ben.name, country: 'KE' })).toBe('unknown');
      await expect(step(p, 'QUOTED')).rejects.toThrow(/R5: beneficiary/);
      await screenSubject(db, u.screening, { subjectType: 'beneficiary', subjectId: ben.id, name: ben.name, country: 'KE' });
      expect((await step(p, 'QUOTED')).state).toBe('QUOTED');
    });
    it('scenario 5: a sanctions match after funding and reservation stops the payout instruction', async () => {
      const u = await makeWorld(db);
      const p = (await createPayment(db, req(u))).value;
      for (const st of ['SUBMITTED', 'SCREENING', 'QUOTED'] as const) await step(p, st);
      await approvePayment(db, u.approver, { paymentId: p.id, idempotencyKey: uniq('a') });
      for (const st of ['AWAITING_FUNDS', 'FUNDED'] as const) await step(p, st);
      const pl = await createPool(db, uniq('partner'), 'KES'); const src = await createAccount(db, uniq('s'), 'KES', 'payable');
      await withTransaction(db, (tx) => postJournal(tx, { idempotencyKey: uniq('f'), description: 'f', entries: [{ accountId: pl.ledgerAccountId, currency: 'KES', amount: 100n }, { accountId: src, currency: 'KES', amount: -100n }] }));
      await withTransaction(db, (tx) => reserve(tx, pl.id, p.id, 50n, new Date(Date.now() + 60_000)));
      await step(p, 'RESERVED');
      await screenSubject(db, u.screening, { subjectType: 'beneficiary', subjectId: u.beneficiaryId, name: '[SANCTIONED] Nairobi', country: 'KE' });
      await expect(step(p, 'PAYOUT_INSTRUCTED')).rejects.toThrow(/R5: beneficiary/);
      // the compliant path: hold, then refund the funded money
      await transitionPaymentAs(db, compliance, { paymentId: p.id, to: 'ON_HOLD', idempotencyKey: uniq('t'), reason: 'sanctions match' });
      const refunded = await transitionPaymentAs(db, compliance, { paymentId: p.id, to: 'REFUND_PENDING', idempotencyKey: uniq('t') });
      expect(refunded.value.state).toBe('REFUND_PENDING');
    });
  });

  describe('maker-checker: self-approval is impossible', () => {
    it('refuses a maker who also holds the approver role', async () => {
      const u = await makeWorld(db);
      await addMembership(db, admin1, { userId: u.maker.userId, organisationId: u.orgId, role: 'business_approver', paymentLimit: { amount: 10n ** 12n, currency: 'UGX' } });
      const both = principal(u.maker.userId, ['business_maker', 'business_approver'], u.orgId);
      const p = await toQuoted(u);
      await expect(approvePayment(db, both, { paymentId: p.id, idempotencyKey: uniq('a') })).rejects.toBeInstanceOf(MakerCheckerError);
    });
    it('the database refuses it too, even if the application is bypassed', async () => {
      const u = await makeWorld(db);
      const p = await toQuoted(u);
      await expect(db.query("UPDATE payment SET state='APPROVED', approver_id = maker_id WHERE id=$1", [p.id])).rejects.toThrow(/maker-checker/);
      await expect(db.query("UPDATE payment SET state='APPROVED' WHERE id=$1", [p.id])).rejects.toThrow(/maker-checker/);
      await expect(db.query("UPDATE payment SET approver_id = 'someone' WHERE id=$1", [p.id])).rejects.toThrow(/approver is set once/);
    });
    it('a second authorised person can approve; the approver is recorded and cannot be changed', async () => {
      const u = await makeWorld(db); const p = await toQuoted(u);
      const a = (await approvePayment(db, u.approver, { paymentId: p.id, idempotencyKey: uniq('a') })).value;
      expect(a).toMatchObject({ state: 'APPROVED', approverId: u.approver.userId });
      await expect(db.query("UPDATE payment SET approver_id='x' WHERE id=$1", [p.id])).rejects.toThrow(/approver is set once/);
    });
    it('enforces approver and maker limits, and an unset limit means no authority', async () => {
      const u = await makeWorld(db);
      const small = uniq('small');
      await addMembership(db, admin1, { userId: small, organisationId: u.orgId, role: 'business_approver', paymentLimit: { amount: 500n, currency: 'UGX' } });
      const noLimit = uniq('nolimit');
      await addMembership(db, admin1, { userId: noLimit, organisationId: u.orgId, role: 'business_approver' });
      const p = await toQuoted(u);
      await expect(approvePayment(db, principal(small, ['business_approver'], u.orgId), { paymentId: p.id, idempotencyKey: uniq('a') })).rejects.toBeInstanceOf(LimitExceededError);
      await expect(approvePayment(db, principal(noLimit, ['business_approver'], u.orgId), { paymentId: p.id, idempotencyKey: uniq('a') })).rejects.toBeInstanceOf(LimitExceededError);
      await expect(createPayment(db, req(u, 10n ** 13n))).rejects.toBeInstanceOf(LimitExceededError);
    });
    it('roles gate who may act: makers cannot approve, approvers cannot create, another org cannot see it', async () => {
      const u = await makeWorld(db); const p = await toQuoted(u);
      await expect(approvePayment(db, u.maker, { paymentId: p.id, idempotencyKey: uniq('a') })).rejects.toBeInstanceOf(AuthError);
      await expect(createPayment(db, { ...req(u), principal: u.approver })).rejects.toBeInstanceOf(AuthError);
      await expect(approvePayment(db, other.approver, { paymentId: p.id, idempotencyKey: uniq('a') })).rejects.toBeInstanceOf(PaymentNotFoundError);
    });
    it('replaying an approval is idempotent and creates nothing new', async () => {
      const u = await makeWorld(db); const p = await toQuoted(u); const k = uniq('a');
      const a = await approvePayment(db, u.approver, { paymentId: p.id, idempotencyKey: k });
      const b = await approvePayment(db, u.approver, { paymentId: p.id, idempotencyKey: k });
      expect(b).toEqual({ value: a.value, replayed: true });
    });
    it('role-based transitions: only the maker submits; business users cannot move money states; compliance holds', async () => {
      const u = await makeWorld(db); const p = await mk(u);
      const otherMaker = uniq('m2');
      await addMembership(db, admin1, { userId: otherMaker, organisationId: u.orgId, role: 'business_maker', paymentLimit: { amount: 10n ** 12n, currency: 'UGX' } });
      await expect(transitionPaymentAs(db, principal(otherMaker, ['business_maker'], u.orgId), { paymentId: p.id, to: 'SUBMITTED', idempotencyKey: uniq('t') })).rejects.toBeInstanceOf(AuthError);
      await transitionPaymentAs(db, u.maker, { paymentId: p.id, to: 'SUBMITTED', idempotencyKey: uniq('t') });
      await expect(transitionPaymentAs(db, u.maker, { paymentId: p.id, to: 'SCREENING', idempotencyKey: uniq('t') })).rejects.toBeInstanceOf(AuthError);
      await expect(transitionPaymentAs(db, u.maker, { paymentId: p.id, to: 'APPROVED', idempotencyKey: uniq('t') })).rejects.toBeInstanceOf(AuthError);
      expect((await transitionPaymentAs(db, ops, { paymentId: p.id, to: 'SCREENING', idempotencyKey: uniq('t') })).value.state).toBe('SCREENING');
      const held = (await transitionPaymentAs(db, compliance, { paymentId: p.id, to: 'ON_HOLD', idempotencyKey: uniq('t'), reason: 'alert' })).value;
      expect(held.state).toBe('ON_HOLD');
      await expect(transitionPaymentAs(db, ops, { paymentId: p.id, to: 'SCREENING', idempotencyKey: uniq('t') })).rejects.toBeInstanceOf(AuthError);
      await expect(transitionPaymentAs(db, compliance, { paymentId: p.id, to: 'QUOTED', idempotencyKey: uniq('t') })).rejects.toBeInstanceOf(IllegalTransitionError);
    });
  });

  describe('R2/R3: every stablecoin request is blocked on seed data', () => {
    const sc = (world = w, over: Record<string, unknown> = {}) => req(world, 1000n, { rail: 'stablecoin', ...over });
    it.each([['UG', 'KE'], ['KE', 'UG'], ['UG', 'RW'], ['KE', 'TZ'], ['RW', 'KE'], ['TZ', 'UG']])('%s -> %s', async (s, d) => {
      await expect(createPayment(db, sc(w, { sourceCountry: s, destinationCountry: d }))).rejects.toBeInstanceOf(PolicyDeniedError);
    });
    it('the database refuses a stablecoin payment too when the application is bypassed', async () => {
      await expect(db.query("INSERT INTO payment (organisation_id, maker_id, amount, currency, source_country, destination_country, rail, idempotency_key) VALUES ($1,'m',1,'UGX','UG','KE','stablecoin',$2)", [w.orgId, uniq('k')])).rejects.toThrow(/R2/);
    });
    it('unknown and disabled corridors are refused (default-deny)', async () => {
      await expect(createPayment(db, req(w, 1000n, { destinationCountry: 'ET' }))).rejects.toThrow(/unknown corridor|violates/);
      const e = await createPayment(db, req(w, 1000n, { sourceCountry: 'UG', destinationCountry: 'RW' })).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(PolicyDeniedError);
      expect((e as PolicyDeniedError).decision.reasons.join()).toMatch(/not enabled/);
    });
    it('denials are audited with their reasons and policy version', async () => {
      const r = await db.query("SELECT payload FROM audit_event WHERE action='policy.denied' ORDER BY seq DESC LIMIT 1");
      expect(r.rows[0].payload.reasons.length).toBeGreaterThan(0);
      expect(r.rows[0].payload.policyVersion).toMatch(/^policy-1:/);
    });

    describe('configuration needed before a stablecoin payment can move (and only then)', () => {
      const at = (d: number) => new Date(Date.now() + d * 86_400_000);
      const setFlag = (on: boolean) => db.query("UPDATE feature_flag SET enabled=$1 WHERE name='stablecoin'", [on]);
      const approve = async (country: string) => {
        const id = await enterApproval(db, admin1, { country, rail: 'stablecoin', reference: `REF-${country}`, evidenceFile: `evidence/${country}.pdf`, validFrom: at(-1), validTo: at(30) });
        return id;
      };
      let ugApproval = ''; let keApproval = '';

      it('flag alone is not enough', async () => {
        await setFlag(true);
        await expect(createPayment(db, sc())).rejects.toBeInstanceOf(PolicyDeniedError);
      });
      it('an entered but unconfirmed approval grants nothing', async () => {
        ugApproval = await approve('UG'); keApproval = await approve('KE');
        await expect(createPayment(db, sc())).rejects.toBeInstanceOf(PolicyDeniedError);
      });
      it('the same person cannot confirm their own entry; only administrators may enter or confirm', async () => {
        await expect(confirmApproval(db, admin1, ugApproval)).rejects.toThrow(/check constraint|approval_check/);
        await expect(enterApproval(db, compliance, { country: 'UG', rail: 'stablecoin', reference: 'x', evidenceFile: 'x', validFrom: at(-1), validTo: at(1) })).rejects.toBeInstanceOf(AuthError);
        await expect(confirmApproval(db, ops, ugApproval)).rejects.toBeInstanceOf(AuthError);
        await expect(db.query("UPDATE approval SET confirmed_by = entered_by, confirmed_at = now() WHERE id=$1", [ugApproval])).rejects.toThrow();
      });
      it('confirmed approvals with no licensed VASP partner and no approved token are still blocked', async () => {
        await confirmApproval(db, admin2, ugApproval); await confirmApproval(db, admin2, keApproval);
        const e = await createPayment(db, sc()).catch((x: unknown) => x);
        expect(e).toBeInstanceOf(PolicyDeniedError);
        const reasons = (e as PolicyDeniedError).decision.reasons.join();
        expect(reasons).toMatch(/licensed partner/); expect(reasons).toMatch(/approved stablecoin token/);
        expect(reasons).not.toMatch(/approval for/); // the approvals themselves are now fine
      });
      it('with every condition satisfied the payment is allowed, and it can be quoted', async () => {
        await db.query("INSERT INTO partner (name, country, type, licence_ref, licence_expiry, adapter_key, rails) VALUES ('Sim VASP UG','UG','licensed_vasp','SIM-V-UG','2099-01-01','sim-vasp-ug','{stablecoin}'),('Sim VASP KE','KE','licensed_vasp','SIM-V-KE','2099-01-01','sim-vasp-ke','{stablecoin}')");
        await db.query("UPDATE corridor SET approved_stablecoin_token='TESTUSD' WHERE source_country='UG' AND destination_country='KE'");
        const vk = await createPool(db, 'sim-vasp-ke', 'KES'); const vs = await createAccount(db, uniq('f'), 'KES', 'payable');
        await createPool(db, 'sim-vasp-ug', 'UGX');
        await withTransaction(db, (tx) => postJournal(tx, { idempotencyKey: uniq('f'), description: 'f', entries: [{ accountId: vk.ledgerAccountId, currency: 'KES', amount: 10n ** 9n }, { accountId: vs, currency: 'KES', amount: -(10n ** 9n) }] }));
        const p = (await createPayment(db, sc())).value;
        for (const s of ['SUBMITTED', 'SCREENING', 'QUOTED'] as const) await step(p, s);
        expect((await db.query('SELECT state FROM payment WHERE id=$1', [p.id])).rows[0].state).toBe('QUOTED');
      });
      it('revoking one approval stops the next step at once (scenario 7), in the engine and in the database', async () => {
        const p = (await createPayment(db, sc())).value;
        for (const s of ['SUBMITTED', 'SCREENING', 'QUOTED'] as const) await step(p, s);
        await revokeApproval(db, admin2, keApproval, 'regulator withdrew');
        await expect(approvePayment(db, w.approver, { paymentId: p.id, idempotencyKey: uniq('a') })).rejects.toThrow(/R2/);
      });
      it('an approval whose validity ends before the instruction blocks it, even if the database clock lags', async () => {
        await setFlag(true);
        const fresh = await approve('KE'); await confirmApproval(db, admin2, fresh);
        const p = (await createPayment(db, sc())).value;
        for (const s of ['SUBMITTED', 'SCREENING'] as const) await step(p, s);
        await expect(step(p, 'QUOTED', at(60))).rejects.toBeInstanceOf(PolicyDeniedError); // 60 days on, approvals have lapsed
      });
      it('switching the flag off blocks everything again', async () => {
        await setFlag(false);
        await expect(createPayment(db, sc())).rejects.toBeInstanceOf(PolicyDeniedError);
      });
    });
  });

  describe('screening rules', () => {
    it('AI risk scoring can add a review flag but can never clear anything', async () => {
      const u = await makeWorld(db);
      await recordAiRiskFlag(db, { type: 'beneficiary', id: u.beneficiaryId }, { value: 91, reasons: ['velocity'], inputs: { n: 12 } });
      expect((await getBeneficiary(db, u.maker, u.beneficiaryId))?.screeningStatus).toBe('review');
      await expect(db.query("INSERT INTO screening_result (subject_type, subject_id, provider, outcome) VALUES ('beneficiary',$1,'ai_risk','clear')", [u.beneficiaryId])).rejects.toThrow();
    });
    it('a manual decision must name the reviewer and only compliance may record it', async () => {
      const u = await makeWorld(db);
      await recordAiRiskFlag(db, { type: 'beneficiary', id: u.beneficiaryId }, { value: 90, reasons: [], inputs: {} });
      await expect(recordManualReview(db, ops, { type: 'beneficiary', id: u.beneficiaryId }, 'clear', 'ok')).rejects.toBeInstanceOf(AuthError);
      await expect(db.query("INSERT INTO screening_result (subject_type, subject_id, provider, outcome) VALUES ('beneficiary',$1,'manual','clear')", [u.beneficiaryId])).rejects.toThrow();
      await recordManualReview(db, compliance, { type: 'beneficiary', id: u.beneficiaryId }, 'clear', 'false positive, documents checked');
      expect((await getBeneficiary(db, u.maker, u.beneficiaryId))?.screeningStatus).toBe('clear');
    });
    it('results are append-only and the newest wins', async () => {
      const u = await makeWorld(db);
      await expect(db.query("UPDATE screening_result SET outcome='clear'")).rejects.toThrow(/append-only/);
      await screenSubject(db, u.screening, { subjectType: 'beneficiary', subjectId: u.beneficiaryId, name: '[SANCTIONED] X', country: 'KE' });
      expect((await getBeneficiary(db, u.maker, u.beneficiaryId))?.screeningStatus).toBe('hit');
    });
  });

  describe('beneficiary data protection', () => {
    it('stores only ciphertext, binds it to its row, and reveals it only to payout roles, with an audit trail', async () => {
      const u = await makeWorld(db);
      const row = (await db.query<{ account_details: Buffer; key_id: string }>('SELECT account_details, key_id FROM beneficiary WHERE id=$1', [u.beneficiaryId])).rows[0]!;
      expect(row.account_details.toString('utf8')).not.toContain('0011223344');
      expect(row.account_details.toString('latin1')).not.toContain('SIMBANK');
      expect(decryptJson(u.keys, row.key_id, row.account_details, `beneficiary:${u.beneficiaryId}`)).toMatchObject({ account_number: '0011223344' });
      expect(() => decryptJson(u.keys, row.key_id, row.account_details, 'beneficiary:other')).toThrow();
      await expect(revealAccountDetails(db, u.keys, u.maker, u.beneficiaryId)).rejects.toBeInstanceOf(AuthError);
      expect(await revealAccountDetails(db, u.keys, partnerOp, u.beneficiaryId)).toMatchObject({ bank: 'SIMBANK' });
      const audit = await db.query("SELECT payload::text AS p FROM audit_event WHERE entity_id=$1", [u.beneficiaryId]);
      for (const r of audit.rows) { expect(r.p).not.toContain('0011223344'); expect(r.p).not.toContain('SIMBANK'); }
      expect(audit.rows.length).toBeGreaterThanOrEqual(2);
    });
    it('beneficiary details are immutable', async () => {
      await expect(db.query("UPDATE beneficiary SET name='Other' WHERE id=$1", [w.beneficiaryId])).rejects.toThrow(/immutable/);
    });
  });

  describe('tenant isolation (database and application)', () => {
    const asTenant = async <T>(orgId: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
      withTransaction(db, fn, { kind: 'tenant', organisationId: orgId });

    it('a tenant sees only its own rows in every tenant table', async () => {
      await mk(w); await mk(other);
      for (const table of ['payment', 'beneficiary', 'organisation', 'membership']) {
        const rows = await asTenant(w.orgId, (c) => c.query<{ organisation_id?: string; id: string }>(`SELECT * FROM ${table}`));
        expect(rows.rowCount).toBeGreaterThan(0);
        for (const r of rows.rows) expect(table === 'organisation' ? r.id : r.organisation_id).toBe(w.orgId);
      }
    });
    it('a tenant cannot update or insert across the boundary', async () => {
      const theirs = await mk(other);
      const upd = await asTenant(w.orgId, (c) => c.query("UPDATE payment SET state='SUBMITTED' WHERE id=$1", [theirs.id]));
      expect(upd.rowCount).toBe(0);
      await expect(asTenant(w.orgId, (c) => c.query(
        "INSERT INTO payment (organisation_id, maker_id, amount, currency, source_country, destination_country, idempotency_key) VALUES ($1,'m',1,'UGX','UG','KE',$2)", [other.orgId, uniq('k')]))).rejects.toThrow(/row-level security/);
    });
    it('a tenant cannot reach audit payloads or write configuration', async () => {
      await expect(asTenant(w.orgId, (c) => c.query('SELECT payload FROM audit_event'))).rejects.toThrow(/permission denied/);
      await expect(asTenant(w.orgId, (c) => c.query("UPDATE feature_flag SET enabled = true"))).rejects.toThrow(/permission denied/);
      await expect(asTenant(w.orgId, (c) => c.query("UPDATE corridor SET enabled = true"))).rejects.toThrow(/permission denied/);
    });
    it('another organisation\'s payment looks like it does not exist', async () => {
      const theirs = await mk(other);
      await expect(getPaymentAs(db, w.maker, theirs.id)).rejects.toBeInstanceOf(PaymentNotFoundError);
      expect(await getBeneficiary(db, w.maker, other.beneficiaryId)).toBeNull();
      expect(await getOrganisation(db, w.maker, other.orgId)).toBeNull();
      await expect(transitionPaymentAs(db, w.maker, { paymentId: theirs.id, to: 'SUBMITTED', idempotencyKey: uniq('t') })).rejects.toBeInstanceOf(PaymentNotFoundError);
    });
    it('cannot create a payment for, or with a beneficiary of, another organisation', async () => {
      await expect(createPayment(db, { ...req(other), principal: w.maker })).rejects.toBeInstanceOf(AuthError); // maker of w acting for other's org
      await expect(createPayment(db, req(w, 1000n, { beneficiaryId: other.beneficiaryId }))).rejects.toThrow();
    });
    it('staff roles can see across tenants', async () => {
      const theirs = await mk(other);
      expect((await getPaymentAs(db, ops, theirs.id)).id).toBe(theirs.id);
    });
  });

  describe('flows that still work end to end under tenant scope', () => {
    it('draft -> submitted -> quoted -> approved with audit and outbox, as separate people', async () => {
      const u = await makeWorld(db);
      const p = (await createPayment(db, req(u))).value;
      await transitionPaymentAs(db, u.maker, { paymentId: p.id, to: 'SUBMITTED', idempotencyKey: uniq('t') });
      await transitionPaymentAs(db, ops, { paymentId: p.id, to: 'SCREENING', idempotencyKey: uniq('t') });
      await expect(transitionPaymentAs(db, ops, { paymentId: p.id, to: 'QUOTED', idempotencyKey: uniq('t') })).rejects.toThrow(/live quote/); // no quote, no QUOTED
      await quoteIt(db, p.id);
      const a = (await approvePayment(db, u.approver, { paymentId: p.id, idempotencyKey: uniq('a') })).value;
      expect(a.state).toBe('APPROVED');
      const events = await db.query("SELECT actor_id, action, payload->>'to' AS to FROM audit_event WHERE entity_type='payment' AND entity_id=$1 ORDER BY seq", [p.id]);
      expect(events.rows.map((r) => r.to ?? r.action)).toEqual(['payment.created', 'SUBMITTED', 'SCREENING', 'QUOTED', 'APPROVED']);
      expect(events.rows[4].actor_id).toBe(u.approver.userId);
      expect(events.rows[0].actor_id).toBe(u.maker.userId);
    });
  });

  it('ledger and reservations still work alongside (smoke)', async () => {
    const pl = await createPool(db, uniq('partner'), 'KES'); const src = await createAccount(db, uniq('s'), 'KES', 'payable');
    await withTransaction(db, (tx) => postJournal(tx, { idempotencyKey: uniq('f'), description: 'f', entries: [{ accountId: pl.ledgerAccountId, currency: 'KES', amount: 5n }, { accountId: src, currency: 'KES', amount: -5n }] }));
    const p = await mk();
    await withTransaction(db, (tx) => reserve(tx, pl.id, p.id, 5n, new Date(Date.now() + 1000)));
  });
});
