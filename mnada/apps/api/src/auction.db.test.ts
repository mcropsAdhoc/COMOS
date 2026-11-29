import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDueAuctions, confirmProviderApproval, enterProviderApproval, getAuction, openAuction, revokeProviderApproval } from './auction.js';
import { runIntegrity } from './integrity.js';
import { getBatch, settleResiduals } from './netting.js';
import { confirmEvidence, enterEvidence, readinessReport } from './readiness.js';
import type { SettlementDeps } from './settlement.js';
import { reconcileStatements } from './statements.js';
import { TEST_DB_URL } from './test-db.js';
import { createFlowHarness } from './test-flows.js';
import { admin1, admin2, ops } from './test-fixtures.js';

const sha = 'a'.repeat(64);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!TEST_DB_URL)('M8: the sealed-bid liquidity auction (simulators only)', () => {
  let h: Awaited<ReturnType<typeof createFlowHarness>>;
  let db: pg.Pool; let d: SettlementDeps; let a: ReturnType<typeof h.reg.get>; let b: typeof a; let c: typeof a; let x: typeof a;
  const at = (n: number) => new Date(Date.now() + n * 86_400_000);
  const approve = async (k: string) => { const id = await enterProviderApproval(db, admin1, { adapterKey: k, debtorCurrency: 'UGX', creditorCurrency: 'KES', reference: `AGR-${k}`, evidenceFile: 'evidence/lp.pdf', validFrom: at(-1), validTo: at(30) }); await confirmProviderApproval(db, admin2, id); return id; };
  const drive = async () => { for (let i = 0; i < 5; i++) { await h.settleAll(); for (const p of [a, b, c, x]) p.settleAll(); } };   // the providers finish their transfers too
  const newBatch = async () => { await h.pay('ugke', 10_000_000n); const [bt] = await h.net(); return bt!; };   // netting plans the residual; nothing is sent until the sweep runs
  const transfer = async (batchId: string) => (await db.query('SELECT * FROM settlement_transfer WHERE batch_id=$1', [batchId])).rows[0];
  const lpCalls = () => a.calls.residual + b.calls.residual + c.calls.residual;
  const closeAfterDeadline = async () => { await sleep(1300); await settleResiduals(d); };
  const closeOnly = async () => { await sleep(1300); await closeDueAuctions(d); };   // awards, but does not instruct yet
  const cleanSlate = () => { for (const p of [a, b, c, x]) { p.enableLiquidity(10); p.setBidValidity(3_600_000).overchargeBy(0n); } };

  beforeAll(async () => {
    h = await createFlowHarness(); ({ db } = h); a = h.reg.get('sim-lp-a'); b = h.reg.get('sim-lp-b'); c = h.reg.get('sim-lp-c'); x = h.reg.get('sim-lp-x');
    d = { ...h.d, auctionSeconds: 1 };
    for (const p of [a, b, c, x]) { p.setSettlementRate('UGX', 'KES', '0.1'); p.peer = (k) => h.reg.get(k); }
    for (const k of ['sim-lp-a', 'sim-lp-b', 'sim-lp-c', 'sim-lp-x']) {
      await db.query("INSERT INTO partner (name, country, type, licence_ref, licence_expiry, adapter_key, rails) VALUES ($1,'ZA','liquidity_provider',$2,'2099-01-01',$3,'{bank}')", [`Sim LP ${k}`, `LIC-${k}`, k]);
    }
  });
  afterAll(async () => { h.restoreRates(); await h.drop(); });

  describe('the legal gate: built ahead of the plan, so the plan\'s condition is enforced in the database', () => {
    it('refuses to switch on, and refuses to open an auction, with no legal opinion on file', async () => {
      await expect(db.query("UPDATE feature_flag SET enabled=true WHERE name='liquidity_auction'")).rejects.toThrow(/no confirmed, unexpired legal opinion/);
      const bt = await newBatch();
      await approve('sim-lp-a');
      await expect(openAuction(d, ops, bt.id)).rejects.toThrow(/not enabled|legal opinion/);
      expect((await db.query('SELECT count(*)::int AS n FROM auction')).rows[0].n).toBe(0);
      await drive();   // the residual still settles by its normal route
      expect((await getBatch(db, bt.id))!.state).toBe('settled');
    });
    it('an unconfirmed, a self-confirmed and an expired opinion do not count; a confirmed one does', async () => {
      const mk = (over: object = {}) => enterEvidence(db, admin1, { kind: 'legal_opinion', scope: 'liquidity_auction', reference: 'OPINION-1', sha256: sha, signer: 'Counsel LLP', ...over });
      const flag = () => db.query("UPDATE feature_flag SET enabled=true WHERE name='liquidity_auction'");
      const unconfirmed = await mk(); void unconfirmed;
      await expect(flag()).rejects.toThrow(/legal opinion/);
      await expect(confirmEvidence(db, admin1, unconfirmed)).rejects.toThrow();
      const expired = await mk({ validUntil: '2020-01-01' }); await confirmEvidence(db, admin2, expired);
      await expect(flag()).rejects.toThrow(/legal opinion/);
      const good = await mk({ reference: 'OPINION-2' }); await confirmEvidence(db, admin2, good);
      await flag();
      // and it is NOT the general legal opinion the go-live gate asks for
      const r = await readinessReport(db, { alertNotifierConfigured: true, mode: 'simulator' });
      expect(JSON.stringify(r)).toMatch(/legal_opinion/);
      expect(r.items.find((i) => i.id === 'legal_opinion')?.status).not.toBe('met');   // an auction-only opinion does not satisfy the go-live gate
    });
  });

  describe('bidding', () => {
    beforeAll(async () => { cleanSlate(); await approve('sim-lp-b'); await approve('sim-lp-c'); });   // sim-lp-x is registered but never approved

    it('asks only approved providers; bids are sealed until the deadline; nothing is sent while it is open', async () => {
      a.enableLiquidity(30); b.enableLiquidity(-20); c.enableLiquidity(10); x.enableLiquidity(-500);
      const bt = await newBatch();
      const view = await openAuction(d, ops, bt.id);
      expect(view.state).toBe('open'); expect(view.bids.map((q) => q.provider)).toEqual(['sim-lp-a', 'sim-lp-b', 'sim-lp-c']);
      expect(x.bidRequests).toHaveLength(0);                                    // never approved, never asked
      expect(view.bids.every((q) => q.status === 'sealed' && q.debit === null)).toBe(true);
      const raw = (await db.query('SELECT sealed, debit_amount FROM auction_bid WHERE auction_id=$1', [view.id])).rows;
      expect(raw.every((r) => Buffer.isBuffer(r.sealed) && r.debit_amount === null)).toBe(true);
      await expect(db.query("UPDATE auction_bid SET status='valid', debit_amount=1 WHERE auction_id=$1", [view.id])).rejects.toThrow(/sealed/);
      await expect(db.query("UPDATE auction SET state='no_award', closed_at=now() WHERE id=$1", [view.id])).rejects.toThrow(/before its deadline/);
      await settleResiduals(d);
      expect(lpCalls()).toBe(0); expect((await transfer(bt.id)).external_ref).toBeNull();   // while open, nothing is sent
      await expect(db.query("INSERT INTO auction_bid (auction_id, provider_adapter, status) VALUES ($1,'sim-lp-x','declined')", [view.id])).resolves.toBeDefined(); // placed in time...
      await closeAfterDeadline();
      await expect(db.query("INSERT INTO auction_bid (auction_id, provider_adapter, status) VALUES ($1,'sim-lp-y','declined')", [view.id])).rejects.toThrow(/bidding is closed/);
      const done = (await getAuction(db, view.id))!;
      expect(done.state).toBe('awarded');
      expect(done.winner).toEqual({ provider: 'sim-lp-b', debit: '9945070' });  // 9,965,000 less 20 bps, rounded up: the lowest all-in debit
      expect(done.bids.find((q) => q.provider === 'sim-lp-a')).toMatchObject({ status: 'valid', debit: '9994895' });
      const t = await transfer(bt.id);
      expect(t).toMatchObject({ rail: 'auction', provider_adapter: 'sim-lp-b', agreed_debit: '9945070' });
      // the transfer settles through the same flow, the same ledger and the same reconciliation
      const before = await h.snap();
      await drive();
      expect((await getBatch(db, bt.id))!.state).toBe('settled');
      expect(b.calls.residual).toBe(1); expect(a.calls.residual + c.calls.residual).toBe(0);
      const dlt = h.delta(before, await h.snap());
      expect(dlt.ugPool).toBe(-9_945_070n);                               // the debtor partner was debited exactly the winning bid (the bank route would have cost 9,965,000)
      expect(dlt.kePool).toBe(99_650_000n);                                // and the creditor received exactly what it was owed
      expect(dlt.diffU + dlt.diffK).not.toBe(0n);                          // and the saving is tracked in the FX difference account
      const w = { from: new Date(Date.now() - 3_600_000), to: new Date(Date.now() + 60_000) };
      for (const k of ['sim-bank-ug', 'sim-bank-ke', 'sim-lp-b']) expect(await reconcileStatements(d, k, w.from, w.to)).toMatchObject({ exceptions: 0, positionBreaks: 0 });
      await h.healthy();
      expect((await runIntegrity(db)).checks.filter((q) => !q.ok)).toEqual([]);
    });

    it('a tie goes to the earlier bid, then to the provider key: the result never depends on luck', async () => {
      cleanSlate(); a.nextBid({ debit: 9_900_000n }); b.nextBid({ debit: 9_900_000n }); c.nextBid({ debit: 9_950_000n });
      const bt = await newBatch(); const v = await openAuction(d, ops, bt.id); await closeAfterDeadline();
      expect((await getAuction(db, v.id))!.winner).toEqual({ provider: 'sim-lp-a', debit: '9900000' });
      await drive();
    });

    it('excludes a bid that is dearer than the reserve, expired, or from a provider approved no longer; declines and timeouts are recorded', async () => {
      cleanSlate();
      a.nextBid({ debit: 10n ** 12n });             // far above the reserve
      b.nextBid('timeout');                          // never answers
      c.nextBid({ debit: 9_960_000n });
      const bt = await newBatch(); const v = await openAuction({ ...d, auctionBidTimeoutMs: 200 }, ops, bt.id);
      expect(v.bids.map((q) => [q.provider, q.status])).toEqual([['sim-lp-a', 'sealed'], ['sim-lp-b', 'error'], ['sim-lp-c', 'sealed']]);
      await closeAfterDeadline();
      const done = (await getAuction(db, v.id))!;
      expect(done.bids.find((q) => q.provider === 'sim-lp-a')).toMatchObject({ status: 'excluded', reason: 'dearer than the reserve' });
      expect(done.winner).toEqual({ provider: 'sim-lp-c', debit: '9960000' });
      await drive();
      expect((await getBatch(db, bt.id))!.state).toBe('settled');
    });

    it('a provider revoked between bidding and the award is excluded, even with the lowest bid', async () => {
      cleanSlate(); a.nextBid({ debit: 9_800_000n }); b.nextBid({ debit: 9_900_000n }); c.nextBid('no_bid');
      const bt = await newBatch(); const v = await openAuction(d, ops, bt.id);
      const approval = (await db.query("SELECT id FROM liquidity_provider_approval WHERE adapter_key='sim-lp-a' AND revoked_at IS NULL")).rows[0].id;
      await revokeProviderApproval(db, admin2, approval, 'due diligence found a problem');
      await closeAfterDeadline();
      const done = (await getAuction(db, v.id))!;
      expect(done.bids.find((q) => q.provider === 'sim-lp-a')).toMatchObject({ status: 'excluded', reason: 'the provider is no longer approved or licensed' });
      expect(done.winner?.provider).toBe('sim-lp-b');
      await drive(); await approve('sim-lp-a');
    });

    it('no valid bid: no award, a note on the queue, and the residual goes by its planned route; one auction per residual', async () => {
      cleanSlate(); a.nextBid('no_bid'); b.nextBid('no_bid'); c.nextBid('no_bid');
      const bt = await newBatch(); const v = await openAuction(d, ops, bt.id); await closeAfterDeadline();
      expect((await getAuction(db, v.id))!.state).toBe('no_award');
      expect((await h.exceptionsOf('auction_no_award')).at(-1)).toMatchObject({ batch: bt.id });
      await drive();
      expect(await transfer(bt.id)).toMatchObject({ rail: 'bank', auction_id: null, state: 'succeeded' });
      await expect(openAuction(d, ops, bt.id)).rejects.toThrow(/one auction per residual|only a residual that has not been sent/);
    });
  });

  describe('after the award', () => {
    it('removing the winner\'s approval before it is instructed stops the transfer: nothing is sent', async () => {
      cleanSlate(); a.nextBid('no_bid'); c.nextBid('no_bid'); b.nextBid({ debit: 9_940_000n });
      const bt = await newBatch(); await openAuction(d, ops, bt.id); await closeOnly();
      const calls = b.calls.residual;
      const t0 = await transfer(bt.id);
      expect(t0).toMatchObject({ rail: 'auction', provider_adapter: 'sim-lp-b', external_ref: null });
      const approval = (await db.query("SELECT id FROM liquidity_provider_approval WHERE adapter_key='sim-lp-b' AND revoked_at IS NULL")).rows[0].id;
      await revokeProviderApproval(db, admin2, approval, 'licence suspended');
      await settleResiduals(d); await settleResiduals(d);
      expect(b.calls.residual).toBe(calls);
      expect((await h.exceptionsOf('auction_provider_unapproved')).at(-1)).toMatchObject({ provider: 'sim-lp-b' });
      expect((await transfer(bt.id)).external_ref).toBeNull();
      await approve('sim-lp-b');
      await drive();
      expect((await getBatch(db, bt.id))!.state).toBe('settled');
    });

    it('a provider that charges more than it bid is caught: nothing is posted and it lands on the queue', async () => {
      cleanSlate(); a.nextBid('no_bid'); c.nextBid('no_bid'); b.nextBid({ debit: 9_940_000n }); b.overchargeBy(1n);
      const bt = await newBatch(); await openAuction(d, ops, bt.id); await closeAfterDeadline(); await drive();
      expect(await transfer(bt.id)).toMatchObject({ state: 'amount_mismatch' });
      expect((await getBatch(db, bt.id))!.state).toBe('needs_attention');
      expect((await h.exceptionsOf('residual_amount_mismatch')).at(-1)).toMatchObject({ batch: bt.id, debited: '9940001' });
      b.overchargeBy(0n);
    });

    it('a lost answer after the provider acted is resolved by asking, and it pays once', async () => {
      cleanSlate(); a.nextBid('no_bid'); c.nextBid('no_bid'); b.nextBid({ debit: 9_940_000n });
      const bt = await newBatch(); await openAuction(d, ops, bt.id); await closeOnly();
      const moved = b.moved.residual; b.next('timeout_after');
      await drive();
      expect((await getBatch(db, bt.id))!.state).toBe('settled'); expect(b.moved.residual).toBe(moved + 1);
      await h.healthy();
    });
  });

  describe('the database, if the application were bypassed', () => {
    it('will not award anything but the lowest valid bid, hand a transfer to a provider no auction awarded, or let a bid be swapped', async () => {
      cleanSlate(); const bt = await newBatch(); const v = await openAuction(d, ops, bt.id); await sleep(1300);   // past the deadline, not yet closed by the application
      const bids = (await db.query('SELECT id, provider_adapter FROM auction_bid WHERE auction_id=$1 ORDER BY provider_adapter', [v.id])).rows;
      await db.query("UPDATE auction_bid SET status='valid', debit_amount=$2 WHERE id=$1", [bids[0].id, '9900000']);
      await db.query("UPDATE auction_bid SET status='valid', debit_amount=$2 WHERE id=$1", [bids[1].id, '9800000']);
      await db.query("UPDATE auction_bid SET status='excluded' WHERE id=$1", [bids[2].id]);
      await expect(db.query("UPDATE auction SET state='awarded', winner_bid_id=$2, winner_adapter=$3, winning_debit=9900000, closed_at=now() WHERE id=$1", [v.id, bids[0].id, bids[0].provider_adapter])).rejects.toThrow(/lowest valid bid/);
      await expect(db.query("UPDATE auction SET state='no_award', closed_at=now() WHERE id=$1", [v.id])).rejects.toThrow(/must be awarded/);
      await expect(db.query("UPDATE auction_bid SET sealed=NULL WHERE id=$1", [bids[0].id])).rejects.toThrow(/cannot be changed|opened stays/);
      const t = await transfer(bt.id);
      await expect(db.query("UPDATE settlement_transfer SET provider_adapter='sim-lp-x' WHERE id=$1", [t.id])).rejects.toThrow(/only by an awarded auction/);
      await expect(db.query("UPDATE settlement_transfer SET rail='auction', auction_id=$2, provider_adapter='sim-lp-a', agreed_debit=1, idempotency_key='sneaky' WHERE id=$1", [t.id, v.id])).rejects.toThrow(/only by an awarded auction/);
      await db.query("UPDATE auction SET state='awarded', winner_bid_id=$2, winner_adapter=$3, winning_debit=9800000, closed_at=now() WHERE id=$1", [v.id, bids[1].id, bids[1].provider_adapter]);
      await expect(db.query("UPDATE settlement_transfer SET rail='auction', auction_id=$2, provider_adapter=$3, agreed_debit=1, idempotency_key='sneaky' WHERE id=$1", [t.id, v.id, bids[1].provider_adapter])).rejects.toThrow(/only by an awarded auction/); // wrong price
      await db.query("UPDATE settlement_transfer SET rail='auction', auction_id=$2, provider_adapter=$3, agreed_debit=9800000, idempotency_key='ok-key' WHERE id=$1", [t.id, v.id, bids[1].provider_adapter]);
      await expect(db.query("UPDATE settlement_transfer SET agreed_debit=9000000 WHERE id=$1", [t.id])).rejects.toThrow(/final/);
      await expect(db.query("UPDATE auction SET winning_debit=1 WHERE id=$1", [v.id])).rejects.toThrow();
    });
  });
});
