import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { confirmApproval, enterApproval, revokeApproval } from './approvals.js';
import { runIntegrity } from './integrity.js';
import { confirmStablecoinSetting, enterStablecoinSetting } from './stablecoin-settings.js';
import { getBatch, pegDeviationBps, settleResiduals } from './netting.js';
import type { SettlementDeps } from './settlement.js';
import { reconcileStatements } from './statements.js';
import { TEST_DB_URL } from './test-db.js';
import { createFlowHarness } from './test-flows.js';
import { admin1, admin2, ops } from './test-fixtures.js';
import { confirmAttemptClosure, proposeAttemptClosure } from './attempt-closure.js';

describe('pegDeviationBps', () => {
  it('is exact decimal arithmetic, rounded up', () => {
    expect(pegDeviationBps('1.0000')).toBe(0n);
    expect(pegDeviationBps('1')).toBe(0n);
    expect(pegDeviationBps('0.9993')).toBe(7n);
    expect(pegDeviationBps('1.0051')).toBe(51n);
    expect(pegDeviationBps('0.99')).toBe(100n);
    expect(pegDeviationBps('0.999999')).toBe(1n);   // any deviation counts for at least 1 bp: never rounded away
    expect(() => pegDeviationBps('1e0')).toThrow(); expect(() => pegDeviationBps('-1')).toThrow();
  });
});

describe.skipIf(!TEST_DB_URL)('M7: the stablecoin leg of a residual transfer, and the fallback to bank', () => {
  let h: Awaited<ReturnType<typeof createFlowHarness>>;
  let db: pg.Pool; let ug: Awaited<ReturnType<typeof createFlowHarness>>['ug']; let ke: typeof ug; let d: SettlementDeps;
  let approvals: { ug: string; ke: string } = { ug: '', ke: '' };
  const at = (n: number) => new Date(Date.now() + n * 86_400_000);
  const permitted = async () => (await db.query("SELECT stablecoin_permitted('UG','KE', now()) AS ok")).rows[0].ok as boolean;
  const approveBoth = async () => {
    const ids: string[] = [];
    for (const country of ['UG', 'KE']) { const id = await enterApproval(db, admin1, { country, rail: 'stablecoin', reference: `REF-${country}-${Math.random()}`, evidenceFile: 'evidence/x.pdf', validFrom: at(-1), validTo: at(30) }); await confirmApproval(db, admin2, id); ids.push(id); }
    approvals = { ug: ids[0]!, ke: ids[1]! };
  };
  /** Everything R2 requires, in the order the plan lists it. */
  const configure = async () => {
    await db.query("UPDATE partner SET type='licensed_vasp', rails = (SELECT array_agg(DISTINCT x) FROM unnest(rails || '{stablecoin}'::text[]) x) WHERE adapter_key IN ('sim-bank-ug','sim-bank-ke')");
    await db.query("UPDATE corridor SET approved_stablecoin_token='TESTUSD' WHERE (source_country='UG' AND destination_country='KE') OR (source_country='KE' AND destination_country='UG')");
    ug.enableStablecoin('TESTUSD'); ke.enableStablecoin('TESTUSD');
    await db.query("UPDATE feature_flag SET enabled=true WHERE name='stablecoin'");
    if (!(await permitted())) await approveBoth();
  };
  const transfer = async (batchId: string) => (await db.query('SELECT * FROM settlement_transfer WHERE batch_id=$1', [batchId])).rows[0];
  const attempts = async (batchId: string) => (await db.query('SELECT a.rail, a.outcome, a.reason, a.idempotency_key FROM settlement_attempt a JOIN settlement_transfer t ON t.id=a.transfer_id WHERE t.batch_id=$1 ORDER BY a.seq', [batchId])).rows;
  const window = () => ({ from: new Date(Date.now() - 3_600_000), to: new Date(Date.now() + 60_000) });
  const reconcileBoth = async () => { const { from, to } = window(); return [await reconcileStatements(d, 'sim-bank-ug', from, to), await reconcileStatements(d, 'sim-bank-ke', from, to)]; };
  const outLines = async (sim: typeof ug) => { const { from, to } = window(); return (await sim.statement(from, to)).filter((l) => l.direction === 'out' && l.description.startsWith('residual')); };
  let stuckD: SettlementDeps;
  /** The sweep a few times over: plan, instruct, the partner finishes, resolve. A fallback takes one extra turn. */
  const drive = async () => { for (let i = 0; i < 4; i++) await h.settleAll(); };

  beforeAll(async () => { h = await createFlowHarness(); ({ db, ug, ke, d } = h); stuckD = { ...d, clock: () => new Date(Date.now() + 3_600_000) } /* an hour later: past the confirm time, whatever the approved setting is */; await configure(); });
  afterAll(async () => { h.restoreRates(); await h.drop(); });
  const newBatch = async (amount = 10_000_000n) => { await h.pay('ugke', amount); const [b] = await h.net(); return b!; };

  it('a stablecoin transfer on the test token settles a batch and reconciles to the minor unit, with only fees left in the pools', async () => {
    const before = await h.snap();
    const b = await newBatch();
    expect((await transfer(b.id)).rail).toBe('stablecoin');   // 5 bps beats 25 bps, and policy allows it
    await drive();
    expect((await getBatch(db, b.id))!.state).toBe('settled');
    expect(ug.stablecoinCalls).toHaveLength(1);
    expect(await attempts(b.id)).toMatchObject([{ rail: 'stablecoin', outcome: 'succeeded' }]);
    const d0 = h.delta(before, await h.snap());
    expect(d0).toMatchObject({ fxU: 0n, fxK: 0n, diffU: 0n, diffK: 0n, fundsU: 0n, ugPool: 35_000n, kePool: 0n });
    const [ugRec, keRec] = await reconcileBoth();
    expect(ugRec).toMatchObject({ exceptions: 0, positionBreaks: 0 }); expect(keRec).toMatchObject({ exceptions: 0, positionBreaks: 0 });
    expect(ugRec!.matched).toBeGreaterThan(0);
    await h.healthy();
    expect((await runIntegrity(db)).checks.filter((c) => !c.ok)).toEqual([]);
  });

  it('removing an approval before the send stops the stablecoin transfer: nothing is sent, the bank rail pays, once', async () => {
    const calls = ug.stablecoinCalls.length;
    const b = await newBatch();
    expect((await transfer(b.id)).rail).toBe('stablecoin');
    await revokeApproval(db, admin2, approvals.ke, 'regulator withdrew the approval');
    expect(await permitted()).toBe(false);
    await drive();
    expect(ug.stablecoinCalls).toHaveLength(calls);                 // never reached the provider
    const t = await transfer(b.id);
    expect(t).toMatchObject({ rail: 'bank', fallback_from: 'stablecoin', state: 'succeeded' });
    expect(await attempts(b.id)).toMatchObject([{ rail: 'stablecoin', outcome: 'cancelled' }]);
    expect((await getBatch(db, b.id))!.state).toBe('settled');
    await h.healthy();
    // the database itself refuses a new stablecoin try while the approval is gone, even if the application were bypassed
    const tid = t.id as string;
    await expect(db.query("INSERT INTO settlement_attempt (transfer_id, seq, rail, adapter_key, idempotency_key) VALUES ($1, 99, 'stablecoin', 'sim-bank-ug', 'bypass-1')", [tid])).rejects.toThrow(/R2/);
    await approveBoth();
  });

  it('switching the feature flag off also stops it', async () => {
    const calls = ug.stablecoinCalls.length;
    const b = await newBatch();
    await db.query("UPDATE feature_flag SET enabled=false WHERE name='stablecoin'");
    await drive();
    expect(ug.stablecoinCalls).toHaveLength(calls);
    expect(await transfer(b.id)).toMatchObject({ rail: 'bank', fallback_from: 'stablecoin', state: 'succeeded' });
    await db.query("UPDATE feature_flag SET enabled=true WHERE name='stablecoin'");
  });

  it('a depegged token is never sent: the bank rail pays and the depeg is on the exception queue', async () => {
    const calls = ug.stablecoinCalls.length;
    const b = await newBatch();
    ug.setPeg('0.9900');   // 100 bps off, limit is 50
    await drive();
    ug.setPeg('1.0000');
    expect(ug.stablecoinCalls).toHaveLength(calls);
    expect(await transfer(b.id)).toMatchObject({ rail: 'bank', fallback_from: 'stablecoin', state: 'succeeded' });
    expect((await h.exceptionsOf('stablecoin_depeg')).at(-1)).toMatchObject({ batch: b.id, deviationBps: '100' });
  });

  it('a tolerance two administrators approved overrides the deployment default', async () => {
    const calls = ug.stablecoinCalls.length;
    const id = await enterStablecoinSetting(db, admin1, { maxDepegBps: 5, confirmSeconds: 900, validFrom: new Date(Date.now() - 1000), reason: 'tight while the corridor is new' });
    await confirmStablecoinSetting(db, admin2, id);
    const b = await newBatch();
    ug.setPeg('0.9990');   // 10 bps off: fine at the default 50, too far at the approved 5
    await drive();
    ug.setPeg('1.0000');
    expect(ug.stablecoinCalls).toHaveLength(calls);
    expect(await transfer(b.id)).toMatchObject({ rail: 'bank', fallback_from: 'stablecoin', state: 'succeeded' });
    const loose = await enterStablecoinSetting(db, admin1, { maxDepegBps: 50, confirmSeconds: 900, validFrom: new Date(Date.now() - 500), reason: 'back to the standard tolerance' });
    await confirmStablecoinSetting(db, admin2, loose);
  });

  it('a chain failure in flight falls back to bank WITHOUT paying twice', async () => {
    const calls = ug.stablecoinCalls.length;
    const b = await newBatch();
    ug.nextChain('chain_failed');
    await settleResiduals(d);                       // instructs over stablecoin
    expect(ug.stablecoinCalls).toHaveLength(calls + 1);
    ug.settleAll();                                 // the chain transaction reverts; the provider reports failed
    await settleResiduals(d);                       // falls back
    const mid = await transfer(b.id);
    expect(mid).toMatchObject({ rail: 'bank', fallback_from: 'stablecoin', state: 'pending', external_ref: null });
    expect(mid.idempotency_key).not.toBe(`residual:${b.id}`);   // a new key: the provider would answer the old one with the old transfer
    await drive();
    expect((await getBatch(db, b.id))!.state).toBe('settled');
    expect(await attempts(b.id)).toMatchObject([{ rail: 'stablecoin', outcome: 'failed' }]);
    const lines = (await outLines(ug)).filter((l) => l.description.includes(b.id) || l.idempotencyKey === mid.idempotency_key);
    expect(lines).toHaveLength(1);                  // paid exactly once, by the bank rail
    const [ugRec, keRec] = await reconcileBoth();
    expect(ugRec).toMatchObject({ exceptions: 0 }); expect(keRec).toMatchObject({ exceptions: 0 });
    await h.healthy();
  });

  it('a lost answer after the provider acted is resolved by asking, not by sending again or falling back', async () => {
    const calls = ug.stablecoinCalls.length; const moved = ug.moved.residual;
    const b = await newBatch();
    ug.next('timeout_after');
    await settleResiduals(d);
    await drive();
    expect((await getBatch(db, b.id))!.state).toBe('settled');
    expect(await transfer(b.id)).toMatchObject({ rail: 'stablecoin', fallback_from: null });
    expect(await attempts(b.id)).toMatchObject([{ outcome: 'succeeded' }]);
    expect(ug.stablecoinCalls).toHaveLength(calls + 1); expect(ug.moved.residual).toBe(moved + 1);
    await h.healthy();
  });

  it('a transfer stuck on the chain that cannot be cancelled is NOT sent another way; when it confirms it has paid once', async () => {
    const b = await newBatch();
    ug.nextChain('stuck');
    await settleResiduals(stuckD);
    await settleResiduals(stuckD);                  // past the time limit: asks to cancel, the provider says too late
    const t = await transfer(b.id);
    expect(t).toMatchObject({ rail: 'stablecoin', fallback_from: null });
    expect((await attempts(b.id))[0]).toMatchObject({ outcome: 'in_flight' });
    expect((await h.exceptionsOf('stablecoin_stuck')).at(-1)).toMatchObject({ batch: b.id });
    // the database refuses to open a second route while the first is alive
    await expect(db.query("UPDATE settlement_transfer SET rail='bank', idempotency_key='sneaky', external_ref=NULL, state='pending', attempts=0, fallback_from='stablecoin' WHERE id=$1", [t.id])).rejects.toThrow(/still in flight/);
    ug.confirmStuck(t.idempotency_key);
    await drive();
    expect((await getBatch(db, b.id))!.state).toBe('settled');
    expect(await attempts(b.id)).toMatchObject([{ outcome: 'succeeded' }]);
    expect(ug.moved.residual).toBeGreaterThan(0);
    await h.healthy();
  });

  it('a transfer the provider confirms it cancelled falls back to bank; if the provider pays anyway, reconciliation raises it as a double payment', async () => {
    const b = await newBatch();
    ug.nextChain('held');                           // accepted, but not yet put on the chain
    const firstKey = `residual:${b.id}`;
    await settleResiduals(stuckD);                  // instructs; the time limit is already past, so it asks to cancel: the provider says cancelled, so falling back is safe
    expect(await transfer(b.id)).toMatchObject({ rail: 'bank', fallback_from: 'stablecoin', state: 'pending' });
    expect(await attempts(b.id)).toMatchObject([{ rail: 'stablecoin', outcome: 'cancelled' }]);
    await drive();
    expect((await getBatch(db, b.id))!.state).toBe('settled');
    ug.payAnyway(firstKey);            // a misbehaving provider executes the cancelled transfer
    await reconcileBoth();
    expect((await h.exceptionsOf('paid_after_attempt_ended')).at(-1)).toMatchObject({ adapterKey: 'sim-bank-ug' });
  });

  describe('closing a stuck attempt by hand (two people, and the provider is asked again)', () => {
    const stuck = async () => { const b = await newBatch(); ug.nextChain('stuck'); await settleResiduals(stuckD); await settleResiduals(stuckD); return b; };
    const evidence = 'Provider support (ticket 4471, A. Okello, 14:05 today) confirmed in writing the transfer was dropped and will never execute.';
    it('needs written evidence, an operations proposer and a different administrator; then the bank rail pays once', async () => {
      const b = await stuck();
      await expect(proposeAttemptClosure(db, ops, b.id, 'too short')).rejects.toThrow(/30 characters/);
      await expect(proposeAttemptClosure(db, admin1, b.id, evidence)).rejects.toThrow();            // not an operations role
      const id = await proposeAttemptClosure(db, ops, b.id, evidence);
      await expect(proposeAttemptClosure(db, ops, b.id, evidence)).rejects.toThrow(/already waiting/);
      await expect(confirmAttemptClosure(d, ops, id)).rejects.toThrow();                            // only administrators confirm
      expect((await attempts(b.id))[0]).toMatchObject({ outcome: 'in_flight' });                    // nothing has changed yet
      expect(await confirmAttemptClosure(d, admin1, id)).toBe('closed');
      await expect(confirmAttemptClosure(d, admin2, id)).rejects.toThrow(/already been decided/);
      expect(await transfer(b.id)).toMatchObject({ rail: 'bank', fallback_from: 'stablecoin' });
      expect((await attempts(b.id))[0]).toMatchObject({ outcome: 'failed' });
      await drive();
      expect((await getBatch(db, b.id))!.state).toBe('settled');
      // and if the provider pays after all, reconciliation raises it as a possible double payment
      ug.confirmStuck(`residual:${b.id}`);
      await reconcileBoth();
      expect((await h.exceptionsOf('paid_after_attempt_ended')).at(-1)).toMatchObject({ adapterKey: 'sim-bank-ug' });
    });
    it('is REFUSED when the provider now reports the transfer as paid: it settles normally instead', async () => {
      const b = await stuck();
      const id = await proposeAttemptClosure(db, ops, b.id, evidence);
      ug.confirmStuck(`residual:${b.id}`);                                                          // it confirms before the second person agrees
      expect(await confirmAttemptClosure(d, admin1, id)).toBe('refused');
      expect(await transfer(b.id)).toMatchObject({ rail: 'stablecoin', fallback_from: null });
      await drive();
      expect((await getBatch(db, b.id))!.state).toBe('settled');
      expect(await attempts(b.id)).toMatchObject([{ outcome: 'succeeded' }]);
    });
  });

  it('the database door for a fallback needs a new key, a stablecoin attempt on record, and nothing in flight', async () => {
    const b = await newBatch();
    const t = await transfer(b.id);
    await expect(db.query("UPDATE settlement_transfer SET rail='bank', idempotency_key='k2', fallback_from='stablecoin' WHERE id=$1", [t.id])).rejects.toThrow(/no stablecoin attempt/);
    await expect(db.query("UPDATE settlement_transfer SET rail='bank' WHERE id=$1", [t.id])).rejects.toThrow(/identity is immutable/);
    await drive();
  });
});
