import type pg from 'pg';
import { money } from '@mnada/shared';
import { ScreeningSimulator, SimulatedPartner, SimulatedRegistry } from '@mnada/simulators';
import { withTransaction } from './db.js';
import { balanceMismatches, createAccount, postJournal, unbalancedJournals } from './ledger.js';
import { runNetting, settleResiduals } from './netting.js';
import { confirmPartnerAccount, enterPartnerAccount } from './partner-accounts.js';
import { approvePayment, createPayment, getPayment, transitionPaymentAs, type PaymentView } from './payments.js';
import { advanceUntilStable, handleWebhook, type SettlementDeps } from './settlement.js';
import { verifyAuditChain } from './audit.js';
import { createTestDb } from './test-db.js';
import { admin1, admin2, fxSim, makeWorld, seedOnce, type World } from './test-fixtures.js';
import { expect } from 'vitest';

/* eslint-disable @typescript-eslint/no-explicit-any -- exception details are free-form JSON in tests */
export type Snapshot = Record<'ugPool' | 'kePool' | 'fxU' | 'fxK' | 'diffU' | 'diffK' | 'fundsU' | 'fundsK', bigint>;

/**
 * A database with the dev seed, a verified organisation, partner-owned simulated pools, consistent rates
 * (1 UGX = 0.1 KES, 1 KES = 10 UGX) and confirmed settlement accounts, plus helpers to run payments end to end.
 */
export async function createFlowHarness() {
  const { pool: db, drop } = await createTestDb(); await seedOnce(db);
  const w: World = await makeWorld(db);
  const reg = new SimulatedRegistry(); const ug: SimulatedPartner = reg.get('sim-bank-ug'); const ke: SimulatedPartner = reg.get('sim-bank-ke');
  const d: SettlementDeps = { db, adapters: reg, fx: fxSim, screening: new ScreeningSimulator(), fieldKeys: w.keys };
  const acct = await createAccount(db, 'partner_funding:test:UGX', 'UGX', 'payable');
  const poolAcct = (await db.query("SELECT ledger_account_id FROM pool_account WHERE partner_ref='sim-bank-ug' AND currency='UGX'")).rows[0].ledger_account_id as string;
  await withTransaction(db, (tx) => postJournal(tx, { idempotencyKey: 'seed-open:test:ug', description: 'simulated opening position', entries: [{ accountId: poolAcct, currency: 'UGX', amount: 10n ** 11n }, { accountId: acct, currency: 'UGX', amount: -(10n ** 11n) }] }));
  fxSim.setRate('UGX', 'KES', '0.1'); fxSim.setRate('KES', 'UGX', '10'); fxSim.clock = () => new Date();
  ug.setSettlementRate('UGX', 'KES', '0.1'); ke.setSettlementRate('KES', 'UGX', '10');
  for (const [key, ccy] of [['sim-bank-ke', 'KES'], ['sim-bank-ug', 'UGX']] as const) {
    const id = await enterPartnerAccount(db, w.keys, admin1, { adapterKey: key, currency: ccy, details: { account_number: `SETTLE-${key}`, bank: 'SIMBANK' } });
    await confirmPartnerAccount(db, admin2, id);
  }

  const deliver = async (sim: SimulatedPartner) => { for (const wh of sim.drainWebhooks()) await handleWebhook(d, sim.adapterKey, wh.headers, wh.body); };
  /** Pays one customer payment all the way to PAID. `ugke` = Uganda -> Kenya; otherwise Kenya -> Uganda. */
  const pay = async (dir: 'ugke' | 'keug', amount: bigint): Promise<PaymentView> => {
    const [src, dst, sc, dc] = dir === 'ugke' ? [ug, ke, 'UG', 'KE'] as const : [ke, ug, 'KE', 'UG'] as const;
    const ccy = dir === 'ugke' ? 'UGX' : 'KES';
    const p = (await createPayment(db, { principal: w.maker, organisationId: w.orgId, beneficiaryId: w.beneficiaryId, amount: money(amount, ccy), sourceCountry: sc, destinationCountry: dc, rail: 'local_netting', idempotencyKey: `k-${Math.random()}` })).value;
    await transitionPaymentAs(db, w.maker, { paymentId: p.id, to: 'SUBMITTED', idempotencyKey: `s-${p.id}` });
    expect((await advanceUntilStable(d, p.id)).state).toBe('QUOTED');
    await approvePayment(db, w.approver, { paymentId: p.id, idempotencyKey: `a-${p.id}` });
    expect((await advanceUntilStable(d, p.id)).state).toBe('AWAITING_FUNDS');
    src.buyerPays(src.refFor(`collection:${p.id}`)!, money(amount, ccy)); await deliver(src);
    expect(['PAYOUT_INSTRUCTED', 'PAID']).toContain((await advanceUntilStable(d, p.id)).state);   // a partner that settles instantly is already PAID
    dst.settleAll(); await deliver(dst);
    expect((await getPayment(db, p.id)).state).toBe('PAID');
    return p;
  };
  const bal = async (code: string) => BigInt((await db.query('SELECT b.balance FROM ledger_balance b JOIN ledger_account a ON a.id=b.account_id WHERE a.code=$1', [code])).rows[0]?.balance ?? 0);
  const snap = async (): Promise<Snapshot> => ({ ugPool: await bal('pool:sim-bank-ug:UGX'), kePool: await bal('pool:sim-bank-ke:KES'), fxU: await bal('fx_position:UGX'), fxK: await bal('fx_position:KES'),
    diffU: await bal('fx_difference:UGX'), diffK: await bal('fx_difference:KES'), fundsU: await bal('customer_funds:UGX'), fundsK: await bal('customer_funds:KES') });
  const delta = (a: Snapshot, b: Snapshot): Snapshot => Object.fromEntries((Object.keys(a) as Array<keyof Snapshot>).map((k) => [k, b[k] - a[k]])) as Snapshot;
  const net = async (end = new Date(Date.now() + 5000)) => runNetting(d, { windowEnd: end, actor: { id: 'ops-1' } });
  const settleAll = async () => { await settleResiduals(d); ug.settleAll(); ke.settleAll(); await settleResiduals(d); };
  const exceptionsOf = async (kind: string): Promise<Array<Record<string, any> & { paymentId: string | null }>> => (await db.query('SELECT details, payment_id FROM ops_exception WHERE kind=$1 ORDER BY created_at', [kind])).rows.map((r) => ({ ...(r.details as Record<string, unknown>), paymentId: r.payment_id as string | null }));
  const healthy = async () => { expect(await unbalancedJournals(db)).toEqual([]); expect(await balanceMismatches(db)).toEqual([]); expect(await verifyAuditChain(db)).toBeNull(); };
  const restoreRates = () => { fxSim.setRate('UGX', 'KES', '0.0345'); fxSim.setRate('KES', 'UGX', '28.9'); };
  return { db: db as pg.Pool, drop, w, reg, ug, ke, d, deliver, pay, bal, snap, delta, net, settleAll, exceptionsOf, healthy, restoreRates };
}
