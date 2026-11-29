import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money } from '@mnada/shared';
import type { SimulatedPartner } from '@mnada/simulators';
import { approveResidualAfterFxMove, getBatch, instructResidual, runNetting, settleResiduals } from './netting.js';
import { confirmPartnerAccount, enterPartnerAccount } from './partner-accounts.js';
import { createPayment, getPayment, transitionPaymentAs } from './payments.js';
import { advanceUntilStable, type SettlementDeps } from './settlement.js';
import { TEST_DB_URL } from './test-db.js';
import { createFlowHarness } from './test-flows.js';
import { admin1, fxSim, ops, type World } from './test-fixtures.js';


describe.skipIf(!TEST_DB_URL)('M4: netting and residual settlement', () => {
  let h: Awaited<ReturnType<typeof createFlowHarness>>;
  let db: pg.Pool; let w: World; let ug: SimulatedPartner; let ke: SimulatedPartner; let d: SettlementDeps;
  let pay: typeof h.pay; let snap: typeof h.snap; let delta: typeof h.delta; let net: typeof h.net; let settleAll: typeof h.settleAll; let exceptionsOf: typeof h.exceptionsOf; let healthy: typeof h.healthy;
  beforeAll(async () => { h = await createFlowHarness(); ({ db, w, ug, ke, d, pay, snap, delta, net, settleAll, exceptionsOf, healthy } = h); });
  afterAll(async () => { h.restoreRates(); await h.drop(); });

  // ------------------------------------------------------------ the three acceptance scenarios
  describe('0%, 45% and 100% offset reconcile to the minor unit', () => {
    it('0% offset: one direction only, the whole amount crosses the border by bank transfer, and the pools keep only fees', async () => {
      const before = await snap();
      const p = await pay('ugke', 10_000_000n);
      const [b] = await net();
      expect(b).toMatchObject({ partnerA: 'sim-bank-ke', partnerB: 'sim-bank-ug', currencyA: 'KES', currencyB: 'UGX', offset: 0n, residual: 99_650_000n, offsetBps: 0, creditor: 'A', itemCount: 1,
        grossAtoB: 0n, grossBtoA: 99_650_000n, positionA: 99_650_000n, positionB: -9_965_000n });
      expect((await db.query('SELECT state FROM netting_batch WHERE id=$1', [b!.id])).rows[0].state).toBe('residual_pending');
      const st = (await db.query('SELECT rail, amount, debtor_position, estimated_debit FROM settlement_transfer WHERE batch_id=$1', [b!.id])).rows[0];
      expect(st).toMatchObject({ rail: 'bank', amount: '99650000', debtor_position: '9965000', estimated_debit: '9965000' }); // stablecoin and papss never chosen
      await settleAll();
      expect((await getBatch(db, b!.id))!.state).toBe('settled');
      const d0 = delta(before, await snap());
      expect(d0).toMatchObject({ fxU: 0n, fxK: 0n, diffU: 0n, diffK: 0n, fundsU: 0n });
      expect(d0.ugPool).toBe(35_000n);     // Uganda keeps only its fee (UGX 10,000,000 x 35 bps)
      expect(d0.kePool).toBe(0n);          // Kenya paid out 99,650,000 and was topped up by exactly that
      expect(ug.calls.residual).toBe(1);
      const sent = ug.payoutRequests.at(-1)!;  // the residual instruction carries both partners' identities
      expect(sent).toMatchObject({ purpose: 'netting_residual', amount: money(99_650_000n, 'KES'), debitCurrency: 'UGX' });
      expect(sent.beneficiary.accountDetails).toMatchObject({ account_number: 'SETTLE-sim-bank-ke', adapter_key: 'sim-bank-ke' });
      expect(p.id).toBeDefined();
      await healthy();
    });

    it('45% offset: the smaller direction offsets, only the remainder moves', async () => {
      const before = await snap();
      await pay('ugke', 10_000_000n); await pay('keug', 45_000_000n);
      const [b] = await net();
      expect(b).toMatchObject({ itemCount: 2, grossAtoB: 44_842_500n, grossBtoA: 99_650_000n, offset: 44_842_500n, residual: 54_807_500n, offsetBps: 4500, creditor: 'A', positionA: 54_807_500n, positionB: -5_480_750n });
      expect(b!.offset + b!.residual).toBe(b!.grossBtoA);
      const st = (await db.query('SELECT amount, debtor_position, estimated_debit FROM settlement_transfer WHERE batch_id=$1', [b!.id])).rows[0];
      expect(st).toEqual({ amount: '54807500', debtor_position: '5480750', estimated_debit: '5480750' });
      await settleAll();
      expect((await getBatch(db, b!.id))!.state).toBe('settled');
      const d1 = delta(before, await snap());
      expect(d1).toMatchObject({ fxU: 0n, fxK: 0n, diffU: 0n, diffK: 0n, fundsU: 0n, fundsK: 0n });
      expect(d1.ugPool).toBe(35_000n);     // UG fee only
      expect(d1.kePool).toBe(157_500n);    // KE fee only (KES 450,000.00 x 35 bps)
      await healthy();
    });

    it('100% offset: nothing crosses the border, no transfer is instructed, and the batch settles at once', async () => {
      const before = await snap(); const calls = ug.calls.residual + ke.calls.residual;
      await pay('ugke', 10_000_000n); await pay('keug', 100_000_000n);
      const [b] = await net();
      expect(b).toMatchObject({ offset: 99_650_000n, residual: 0n, offsetBps: 10_000, creditor: null, positionA: 0n, positionB: 0n, state: 'settled' });
      expect((await db.query('SELECT 1 FROM settlement_transfer WHERE batch_id=$1', [b!.id])).rowCount).toBe(0);
      expect(ug.calls.residual + ke.calls.residual).toBe(calls);
      const d2 = delta(before, await snap());
      expect(d2).toMatchObject({ fxU: 0n, fxK: 0n, diffU: 0n, diffK: 0n });
      expect(d2.ugPool).toBe(35_000n); expect(d2.kePool).toBe(350_000n);
      await healthy();
    });
  });

  // ------------------------------------------------------------ rules of netting
  describe('rules', () => {
    it('a payment is netted at most once; two simultaneous runs net each payment exactly once', async () => {
      await pay('ugke', 10_000_000n); await pay('keug', 10_000_000n);
      const [r1, r2] = await Promise.all([net(), net()]);
      expect(r1!.length + r2!.length).toBeLessThanOrEqual(2);
      const batches = [...r1!, ...r2!];
      expect(batches.reduce((n, b) => n + b.itemCount, 0)).toBe(2);
      expect(await net()).toEqual([]);                                       // nothing left
      await expect(db.query('INSERT INTO netting_item (batch_id, payment_id, side, source_net, dest_amount) SELECT batch_id, payment_id, side, source_net, dest_amount FROM netting_item LIMIT 1')).rejects.toThrow(/duplicate|unique/);
      await settleAll();
    });
    it('netting never delays a payout: payments are PAID before any netting happens, and unpaid ones are not netted', async () => {
      const p = await pay('ugke', 10_000_000n);
      expect((await getPayment(db, p.id)).state).toBe('PAID');
      expect((await db.query('SELECT 1 FROM netting_item WHERE payment_id=$1', [p.id])).rowCount).toBe(0);
      // a payment still waiting for funds is not eligible
      const q = (await createPayment(db, { principal: w.maker, organisationId: w.orgId, beneficiaryId: w.beneficiaryId, amount: money(5_000_000n, 'UGX'), sourceCountry: 'UG', destinationCountry: 'KE', rail: 'local_netting', idempotencyKey: `k-${Math.random()}` })).value;
      await transitionPaymentAs(db, w.maker, { paymentId: q.id, to: 'SUBMITTED', idempotencyKey: `s-${q.id}` });
      await advanceUntilStable(d, q.id);
      const batches = await net();
      expect(batches.flatMap((b) => b.id).length).toBeGreaterThan(0);
      expect((await db.query('SELECT 1 FROM netting_item WHERE payment_id=$1', [q.id])).rowCount).toBe(0);
      await settleAll();
    });
    it('the window bounds what is netted', async () => {
      await pay('ugke', 10_000_000n);
      expect(await runNetting(d, { windowEnd: new Date(Date.now() - 3_600_000) })).toEqual([]);   // window ended before the payment was paid
      expect((await net()).length).toBe(1);
      await settleAll();
    });
    it('batch figures, items and settled state are immutable', async () => {
      const b = (await db.query("SELECT id FROM netting_batch WHERE state='settled' LIMIT 1")).rows[0].id as string;
      await expect(db.query('UPDATE netting_batch SET residual_amount = 0 WHERE id=$1', [b])).rejects.toThrow(/immutable/);
      await expect(db.query("UPDATE netting_batch SET state = 'computed' WHERE id=$1", [b])).rejects.toThrow(/stays settled/);
      await expect(db.query('UPDATE netting_item SET source_net = 1 WHERE batch_id=$1', [b])).rejects.toThrow(/append-only/);
      await expect(db.query('DELETE FROM netting_batch WHERE id=$1', [b])).rejects.toThrow(/never deleted/);
    });
    it('every residual route is chosen by policy and cost: stablecoin is never used on seed data', async () => {
      const rails = (await db.query('SELECT DISTINCT rail FROM settlement_transfer')).rows.map((r) => r.rail);
      expect(rails).toEqual(['bank']);
    });
  });

  // ------------------------------------------------------------ residual transfer: blocked, unknown, rejected
  describe('residual transfer failure cases', () => {
    it('refuses to instruct without a two-person-confirmed account for the receiving partner (and the same person cannot confirm)', async () => {
      const id = await enterPartnerAccount(db, w.keys, admin1, { adapterKey: 'sim-bank-ke', currency: 'KES', details: { account_number: 'NEW-UNCONFIRMED' } });
      await expect(confirmPartnerAccount(db, admin1, id)).rejects.toThrow();
      await db.query("DELETE FROM partner_account WHERE false"); // (rows are never deleted; the unconfirmed one simply is not used)
      const sentBefore = ug.payoutRequests.length;
      await pay('ugke', 10_000_000n); await net(); await settleAll();
      expect(ug.payoutRequests.slice(sentBefore).at(-1)!.beneficiary.accountDetails.account_number).toBe('SETTLE-sim-bank-ke'); // the confirmed one
      await expect(db.query("UPDATE partner_account SET account_details = '\\x00' WHERE id=$1", [id])).rejects.toThrow(/immutable/);
    });
    it('a corridor policy no longer allows leaves the batch needing attention, with nothing sent', async () => {
      await pay('ugke', 10_000_000n);
      await db.query("UPDATE corridor SET enabled=false WHERE source_country='UG' AND destination_country='KE'");
      try {
        const calls = ug.calls.residual;
        const [b] = await net(); await settleResiduals(d);
        expect((await getBatch(db, b!.id))!.state).toBe('needs_attention');
        expect(ug.calls.residual).toBe(calls);
        expect((await exceptionsOf('no_residual_route')).length).toBeGreaterThan(0);
      } finally { await db.query("UPDATE corridor SET enabled=true WHERE source_country='UG' AND destination_country='KE'"); }
    });
    it('policy is checked again immediately before the instruction: a corridor disabled after planning stops the transfer', async () => {
      await pay('ugke', 10_000_000n);
      const [b] = await net();                                            // planned while the corridor was enabled
      expect((await getBatch(db, b!.id))!.state).toBe('residual_pending');
      const calls = ug.calls.residual;
      await db.query("UPDATE corridor SET enabled=false WHERE source_country='UG' AND destination_country='KE'");
      try {
        expect(await instructResidual(d, b!.id)).toBe('blocked');
        expect(ug.calls.residual).toBe(calls);                           // nothing was sent
        expect((await exceptionsOf('policy_blocked')).some((x) => x.batch === b!.id)).toBe(true);
      } finally { await db.query("UPDATE corridor SET enabled=true WHERE source_country='UG' AND destination_country='KE'"); }
      await settleAll();
      expect((await getBatch(db, b!.id))!.state).toBe('settled');         // and it goes through once policy allows again
      expect(ug.calls.residual - calls).toBe(1);
    });
    it('scenario 3 for residuals: a timeout after the partner executed is resolved by asking, and the transfer happens once', async () => {
      const calls = ug.calls.residual; const moved = ug.moved.residual;
      await pay('ugke', 10_000_000n);
      ug.next('timeout_after');
      const [b] = await net();
      await settleResiduals(d); await settleResiduals(d); await settleResiduals(d);
      expect((await getBatch(db, b!.id))!.state).toBe('settled');
      expect(ug.calls.residual - calls).toBe(1); expect(ug.moved.residual - moved).toBe(1);
      await healthy();
    });
    it('a partner that rejects the residual leaves the batch open for a human, with nothing posted', async () => {
      await pay('ugke', 10_000_000n);
      ug.next('reject');
      const before = await snap();
      const [b] = await net(); await settleResiduals(d);
      expect((await getBatch(db, b!.id))!.state).toBe('needs_attention');
      expect((await exceptionsOf('residual_rejected')).length).toBeGreaterThan(0);
      expect((await snap()).ugPool - before.ugPool).toBe(0n);                            // nothing was posted for the residual
    });
    it('a partner that credits a different amount than instructed is not trusted: exception, nothing posted', async () => {
      await pay('ugke', 10_000_000n);
      ug.next('wrong_amount');
      const [b] = await net(); await settleAll();
      expect((await getBatch(db, b!.id))!.state).toBe('needs_attention');
      expect((await exceptionsOf('residual_amount_mismatch')).length).toBeGreaterThan(0);
      expect((await db.query('SELECT 1 FROM journal WHERE idempotency_key = $1', [`netting-close:${b!.id}`])).rowCount).toBe(0);
      await healthy();
    });
  });

  // ------------------------------------------------------------ scenario 8
  describe('scenario 8: the currency moves sharply between netting and the residual transfer', () => {
    it('parks the transfer for review instead of sending, then settles at the new rate with the difference tracked in its own account', async () => {
      const before = await snap(); const calls = ug.calls.residual;
      await pay('ugke', 10_000_000n);
      const [b] = await net();                                          // estimate made at 0.1: debit UGX 9,965,000
      fxSim.setRate('UGX', 'KES', '0.12'); ug.setSettlementRate('UGX', 'KES', '0.12');   // UGX strengthens 20%
      try {
        expect(await instructResidual(d, b!.id)).toBe('review');
        expect(ug.calls.residual).toBe(calls);                          // nothing was sent
        const ex = (await exceptionsOf('fx_moved')).at(-1)!;
        expect(ex).toMatchObject({ estimate1: '9965000', estimate2: '8304167', toleranceBps: 100 });
        expect((await getBatch(db, b!.id))!.state).toBe('residual_review');
        await settleResiduals(d);                                       // sweeps do not push it through either
        expect(ug.calls.residual).toBe(calls);
        await expect(approveResidualAfterFxMove(d, w.maker, b!.id, 'looks right to me, thanks')).rejects.toThrow();   // only operations
        await expect(approveResidualAfterFxMove(d, ops, b!.id, 'ok')).rejects.toThrow(/reason/);
        await approveResidualAfterFxMove(d, ops, b!.id, 'rate verified against two sources');
        await settleAll();
      } finally { fxSim.setRate('UGX', 'KES', '0.1'); ug.setSettlementRate('UGX', 'KES', '0.1'); }
      expect((await getBatch(db, b!.id))!.state).toBe('settled');
      const dl = delta(before, await snap());
      expect(dl.diffU).toBe(-1_660_833n);                               // debited 8,304,167 against a position of 9,965,000: a gain, on its own account
      expect(dl.ugPool).toBe(35_000n + 1_660_833n);                     // fee + the gain; nothing else is left at the partner
      expect(dl).toMatchObject({ fxU: 0n, fxK: 0n, kePool: 0n });
      await healthy();
    });
    it('a small move inside the tolerance goes ahead without review', async () => {
      await pay('ugke', 10_000_000n);
      fxSim.setRate('UGX', 'KES', '0.1005'); ug.setSettlementRate('UGX', 'KES', '0.1005');
      try {
        const [b] = await net(); await settleAll();
        expect((await getBatch(db, b!.id))!.state).toBe('settled');
      } finally { fxSim.setRate('UGX', 'KES', '0.1'); ug.setSettlementRate('UGX', 'KES', '0.1'); }
      await healthy();
    });
  });

  it('after everything: every journal balances, stored balances equal a rebuild, FX positions of netted payments are closed, the audit chain holds', async () => {
    await healthy();
    const open = await db.query("SELECT state, count(*)::int AS n FROM netting_batch GROUP BY state");
    expect(open.rows.map((r) => r.state)).toEqual(expect.arrayContaining(['settled']));
  });
});
