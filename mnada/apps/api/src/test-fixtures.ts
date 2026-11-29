import { FxRateSimulator, ScreeningSimulator } from '@mnada/simulators';
import { money, type CurrencyCode } from '@mnada/shared';
import type pg from 'pg';
import type { Principal, Role } from './auth.js';
import { LocalKeyProvider } from './crypto.js';
import { createBeneficiary } from './beneficiaries.js';
import { addMembership, createOrganisation, setKybStatus } from './organisations.js';
import { screenSubject } from './screening.js';
import { applySeed } from './seed.js';
import { randomBytes } from 'node:crypto';
import { withTransaction } from './db.js';
import { quotePayment } from './quotes.js';
import { getPayment, recordFundsReceived } from './payments.js';

export const testKeys = () => new LocalKeyProvider(randomBytes(32).toString('base64'), 'test-key');
let n = 0;
export const uniq = (p: string) => `${p}-${++n}-${randomBytes(3).toString('hex')}`;

export const principal = (userId: string, roles: Role[], organisationId: string | null = null): Principal => ({ userId, organisationId, roles, mfa: true });
export const admin1 = principal('admin-1', ['administrator']);
export const admin2 = principal('admin-2', ['administrator']);
export const ops = principal('ops-1', ['mnada_operations']);
export const compliance = principal('compliance-1', ['compliance_officer']);
export const partnerOp = principal('partner-1', ['partner_operator']);

export interface World {
  orgId: string;
  maker: Principal;
  approver: Principal;
  beneficiaryId: string;
  screening: ScreeningSimulator;
  keys: ReturnType<typeof testKeys>;
}

/** Applies the dev seed once per database (idempotent). */
export async function seedOnce(db: pg.Pool): Promise<void> { await applySeed(db); }

/** A verified, screened organisation with a maker, an approver (both with limits), and a cleared beneficiary. */
export async function makeWorld(db: pg.Pool, opts: { verify?: boolean; country?: string; keys?: ReturnType<typeof testKeys> } = {}): Promise<World> {
  const screening = new ScreeningSimulator();
  const keys = opts.keys ?? testKeys();
  const org = await createOrganisation(db, ops, { legalName: uniq('Acme Trading Ltd'), country: opts.country ?? 'UG', registrationNumber: uniq('REG') });
  const limits = (['UGX', 'KES'] as CurrencyCode[]).map((currency) => ({ amount: 10n ** 12n, currency }));
  const makerId = uniq('maker'); const approverId = uniq('approver');
  await addMembership(db, admin1, { userId: makerId, organisationId: org.id, role: 'business_maker', paymentLimits: limits });
  await addMembership(db, admin1, { userId: approverId, organisationId: org.id, role: 'business_approver', paymentLimits: limits });
  const maker = principal(makerId, ['business_maker'], org.id);
  const approver = principal(approverId, ['business_approver'], org.id);
  if (opts.verify !== false) {
    await setKybStatus(db, compliance, org.id, 'in_review', 'documents received');
    await screenSubject(db, screening, { subjectType: 'organisation', subjectId: org.id, name: org.legalName, country: org.country });
    await setKybStatus(db, compliance, org.id, 'verified', 'checks complete');
  }
  const ben = await createBeneficiary(db, keys, maker, { organisationId: org.id, name: 'Nairobi Supplies Ltd', country: 'KE', payoutMethod: 'bank', accountDetails: { bank: 'SIMBANK', account_number: '0011223344' } });
  await screenSubject(db, screening, { subjectType: 'beneficiary', subjectId: ben.id, name: ben.name, country: ben.country });
  return { orgId: org.id, maker, approver, beneficiaryId: ben.id, screening, keys };
}

/** A DRAFT payment inserted directly (owner role), for tests that need a payment row but not the workflow. */
export async function rawDraftPayment(db: pg.Pool, w: Pick<World, 'orgId' | 'maker'>, amount = 1n): Promise<string> {
  const r = await db.query<{ id: string }>(
    `INSERT INTO payment (organisation_id, maker_id, amount, currency, source_country, destination_country, idempotency_key)
     VALUES ($1,$2,$3,'UGX','UG','KE',$4) RETURNING id`, [w.orgId, w.maker.userId, amount.toString(), uniq('k')]);
  return r.rows[0]!.id;
}
export const ugx = (n: bigint) => money(n, 'UGX');

/** Shared FX simulator for tests that need a quote. Its clock follows the `now` a test passes, so rates are never stale. */
export const fxSim = new FxRateSimulator();
export const quoteIt = (db: pg.Pool, paymentId: string, now?: Date) => {
  fxSim.clock = () => now ?? new Date();
  return quotePayment({ db, fx: fxSim, clock: () => now ?? new Date() }, paymentId);
};
/** Records full funds for a payment (what a confirmed collection would do), so it may move to FUNDED. */
export async function fundIt(db: pg.Pool, paymentId: string): Promise<void> {
  const p = await getPayment(db, paymentId);
  if (!p.fundsReceived) await withTransaction(db, (tx) => recordFundsReceived(tx, paymentId, BigInt(p.amount.amount), new Date()));
}
