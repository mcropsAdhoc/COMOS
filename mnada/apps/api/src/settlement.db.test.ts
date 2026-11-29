import fc from 'fast-check';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money } from '@mnada/shared';
import { ScreeningSimulator, SimulatedPartner, SimulatedRegistry } from '@mnada/simulators';
import { verifyAuditChain } from './audit.js';
import { withTransaction } from './db.js';
import { confirmFee, currentFeeBps, enterFee } from './fees.js';
import { balanceMismatches, createAccount, poolAvailableAmount, postJournal, unbalancedJournals } from './ledger.js';
import { approvePayment, createPayment, getPayment, transitionPaymentAs, type PaymentView } from './payments.js';
import { computeQuote, parseRate } from './quotes.js';
import { advance, advanceUntilStable, handleWebhook, opsDeclareUnknownPayoutFailed, requote, sweep, type SettlementDeps } from './settlement.js';
import { createTestDb, TEST_DB_URL } from './test-db.js';
import { admin1, admin2, compliance, fxSim, makeWorld, ops, seedOnce, type World } from './test-fixtures.js';

const A = 1_000_000n; // UGX 1,000,000
const DEST = 3_437_925n; // KES 34,379.25 in minor units: (1,000,000 - 3,500 fee) x 0.0345 x 100, rounded down

describe.skipIf(!TEST_DB_URL)('M3: quotes, pools and local settlement (Uganda -> Kenya on simulators)', () => {
  let db: pg.Pool; let drop: () => Promise<void>; let w: World;
  beforeAll(async () => { ({ pool: db, drop } = await createTestDb()); await seedOnce(db); w = await makeWorld(db); });
  afterAll(async () => { await drop(); });

  // ------------------------------------------------------------ test harness
  interface Ctx { d: SettlementDeps; ug: SimulatedPartner; ke: SimulatedPartner; setNow(ms: number): void }
  const ctx = (over: Partial<SettlementDeps> = {}): Ctx => {
    let offset = 0;
    const clock = () => new Date(Date.now() + offset);
    const reg = new SimulatedRegistry(); const ug = reg.get('sim-bank-ug'); const ke = reg.get('sim-bank-ke');
    ug.clock = clock; ke.clock = clock; fxSim.clock = clock;
    const d: SettlementDeps = { db, adapters: reg, fx: fxSim, screening: new ScreeningSimulator(), fieldKeys: w.keys, clock, ...over };
    return { d, ug, ke, setNow: (ms) => { offset = ms; } };
  };
  const create = async (amount = A, world = w): Promise<PaymentView> => (await createPayment(db, {
    principal: world.maker, organisationId: world.orgId, beneficiaryId: world.beneficiaryId, amount: money(amount, 'UGX'),
    sourceCountry: 'UG', destinationCountry: 'KE', rail: 'local_netting', idempotencyKey: `k-${Math.random()}` })).value;
  const submit = async (p: PaymentView) => transitionPaymentAs(db, w.maker, { paymentId: p.id, to: 'SUBMITTED', idempotencyKey: `s-${p.id}` });
  const toQuoted = async (c: Ctx, amount = A) => { const p = await create(amount); await submit(p); const r = await advanceUntilStable(c.d, p.id); expect(r.state).toBe('QUOTED'); return p; };
  const approve = (p: PaymentView) => approvePayment(db, w.approver, { paymentId: p.id, idempotencyKey: `a-${p.id}-${Math.random()}` });
  const toAwaiting = async (c: Ctx, amount = A) => {
    const p = await toQuoted(c, amount); await approve(p);
    expect((await advanceUntilStable(c.d, p.id)).state).toBe('AWAITING_FUNDS');
    return { p, ref: c.ug.refFor(`collection:${p.id}`)! };
  };
  const deliver = async (c: Ctx, sim: SimulatedPartner) => {
    const out: string[] = [];
    for (const wh of sim.drainWebhooks()) out.push((await handleWebhook(c.d, sim.adapterKey, wh.headers, wh.body)).status);
    return out;
  };
  const toPaid = async (c: Ctx, amount = A) => {
    const { p, ref } = await toAwaiting(c, amount);
    c.ug.buyerPays(ref, money(amount, 'UGX')); await deliver(c, c.ug);
    expect((await advanceUntilStable(c.d, p.id)).state).toBe('PAYOUT_INSTRUCTED');
    c.ke.settleAll(); await deliver(c, c.ke);
    return p;
  };
  const toReserved = async (c: Ctx) => {
    const { p, ref } = await toAwaiting(c);
    c.ug.buyerPays(ref, money(A, 'UGX')); await deliver(c, c.ug);
    expect((await advance(c.d, p.id)).state).toBe('RESERVED');
    return p;
  };
  const state = async (id: string) => (await getPayment(db, id)).state;
  const bal = async (code: string) => BigInt((await db.query('SELECT b.balance FROM ledger_balance b JOIN ledger_account a ON a.id=b.account_id WHERE a.code=$1', [code])).rows[0]?.balance ?? 0);
  const snapshot = async () => ({
    ugPool: await bal('pool:sim-bank-ug:UGX'), kePool: await bal('pool:sim-bank-ke:KES'), funds: await bal('customer_funds:UGX'),
    fee: await bal('fee_income:UGX'), fxU: await bal('fx_position:UGX'), fxK: await bal('fx_position:KES'),
  });
  const exceptions = async (id: string) => (await db.query('SELECT kind FROM ops_exception WHERE payment_id=$1 ORDER BY created_at', [id])).rows.map((r) => r.kind as string);
  const healthyBooks = async () => {
    expect(await unbalancedJournals(db)).toEqual([]);
    expect(await balanceMismatches(db)).toEqual([]);
    expect(await verifyAuditChain(db)).toBeNull();
  };
  /** Everything the payment ever posted nets to zero per account: nothing was kept or lost. */
  const netByAccount = async (id: string) => (await db.query<{ code: string; net: string }>(
    'SELECT a.code, sum(e.amount)::text AS net FROM entry e JOIN journal j ON j.id=e.journal_id JOIN ledger_account a ON a.id=e.account_id WHERE j.payment_id=$1 GROUP BY a.code', [id])).rows;

  // ------------------------------------------------------------ acceptance: a payment runs end to end
  describe('Uganda -> Kenya, end to end on simulators', () => {
    it('runs DRAFT -> PAID with a correct quote, balanced books, and every rule observed', async () => {
      const c = ctx(); const before = await snapshot();
      const p = await create(); await submit(p);
      expect((await advanceUntilStable(c.d, p.id)).state).toBe('QUOTED');

      const q = (await db.query('SELECT * FROM quote WHERE payment_id=$1', [p.id])).rows[0];
      expect({ fee: q.fee_amount, net: q.net_amount, dest: q.dest_amount, bps: q.fee_bps, rate: q.rate_text }).toEqual({ fee: '3500', net: '996500', dest: String(DEST), bps: 35, rate: '0.0345' });
      expect(q.source_partner).toBe('sim-bank-ug'); expect(q.dest_partner).toBe('sim-bank-ke');

      expect((await approve(p)).value.state).toBe('APPROVED');
      expect((await advanceUntilStable(c.d, p.id)).state).toBe('AWAITING_FUNDS');
      expect(c.ug.calls.collection).toBe(1);

      c.ug.buyerPays(c.ug.refFor(`collection:${p.id}`)!, money(A, 'UGX'));
      expect(await deliver(c, c.ug)).toEqual(['applied']);
      expect((await getPayment(db, p.id)).state).toBe('FUNDED');

      expect((await advanceUntilStable(c.d, p.id)).state).toBe('PAYOUT_INSTRUCTED');
      // R4: the reservation exists before the instruction, and the instruction went to the destination partner only
      expect((await db.query("SELECT amount FROM reservation WHERE payment_id=$1 AND state='active'", [p.id])).rows[0].amount).toBe(String(DEST));
      expect(c.ke.calls.payout).toBe(1);
      expect(c.ug.calls.payout).toBe(0);

      c.ke.settleAll();
      expect(await deliver(c, c.ke)).toEqual(['applied']);
      expect(await state(p.id)).toBe('PAID');

      const after = await snapshot();
      expect({
        ugPool: after.ugPool - before.ugPool, kePool: after.kePool - before.kePool, funds: after.funds - before.funds,
        fee: after.fee - before.fee, fxU: after.fxU - before.fxU, fxK: after.fxK - before.fxK,
      }).toEqual({ ugPool: A, kePool: -DEST, funds: 0n, fee: -3500n, fxU: -996500n, fxK: DEST });
      expect((await db.query("SELECT state FROM reservation WHERE payment_id=$1", [p.id])).rows[0].state).toBe('consumed');
      await healthyBooks();
    });

    it('carries originator and beneficiary information to the partner (travel rule) and never to the audit log', async () => {
      const c = ctx(); const p = await toPaid(c);
      const req = c.ke.payoutRequests.at(-1)!;
      expect(req.paymentId).toBe(p.id);
      expect(req.originator).toMatchObject({ country: 'UG' });
      expect(req.originator.name).toMatch(/Acme Trading/);
      expect(req.beneficiary).toMatchObject({ name: 'Nairobi Supplies Ltd', country: 'KE', payoutMethod: 'bank', accountDetails: { account_number: '0011223344' } });
      expect(req.amount).toEqual(money(DEST, 'KES'));
      const text = (await db.query("SELECT string_agg(payload::text, ' ') AS t FROM audit_event")).rows[0].t as string;
      expect(text).not.toContain('0011223344');
      const box = (await db.query("SELECT string_agg(payload::text, ' ') AS t FROM outbox")).rows[0].t as string;
      expect(box).not.toContain('0011223344');
    });

    it('never holds client money: the ledger only records positions at partners (R1)', async () => {
      const kinds = (await db.query("SELECT DISTINCT kind FROM ledger_account")).rows.map((r) => r.kind).sort();
      expect(kinds.every((k) => ['partner_position', 'payable', 'fee_income', 'fx_position', 'suspense'].includes(k))).toBe(true);
      expect(kinds).not.toContain('mnada_cash');
    });
  });

  // ------------------------------------------------------------ quotes
  describe('quotes', () => {
    it('computes fee (rounded up) and destination amount (rounded down) in minor units', () => {
      const c = computeQuote(money(A, 'UGX'), 'KES', 35, '0.0345');
      expect([c.fee.amount, c.net.amount, c.dest.amount]).toEqual([3500n, 996500n, DEST]);
      expect(computeQuote(money(100n, 'UGX'), 'KES', 35, '0.0345').fee.amount).toBe(1n); // 0.35 rounds up to 1
      expect(computeQuote(money(100000n, 'KES'), 'UGX', 35, '28.9').dest.currency).toBe('UGX'); // 0-decimal destination
      expect(parseRate('0.0345')).toEqual({ num: 345n, den: 10000n });
      expect(() => parseRate('1e3')).toThrow(); expect(() => parseRate('-1')).toThrow(); expect(() => parseRate('0')).toThrow();
    });
    it('property: fee + net = amount, and the destination amount never exceeds the exact value', () => {
      fc.assert(fc.property(fc.bigInt({ min: 100n, max: 10n ** 12n }), fc.integer({ min: 0, max: 1000 }), fc.constantFrom('0.0345', '0.5', '2.7', '28.9', '0.000123'), (a, bps, rate) => {
        const c = computeQuote(money(a, 'UGX'), 'KES', bps, rate);
        expect(c.fee.amount + c.net.amount).toBe(a);
        const r = parseRate(rate);
        expect(c.dest.amount * c.den <= c.net.amount * c.num).toBe(true);        // never promise more than the rate gives
        expect((c.dest.amount + 1n) * c.den > c.net.amount * c.num).toBe(true);  // and never less than one minor unit short
        expect(r.den > 0n).toBe(true);
      }));
    });
    it('refuses to quote when FX is down or stale, or when the amount is too small', async () => {
      const c = ctx();
      const p = await create(); await submit(p);
      try {
        await advance(c.d, p.id); // SUBMITTED -> SCREENING
        fxSim.setDown(true);
        expect((await advance(c.d, p.id)).note).toBe('quote refused: fx_unavailable');
        fxSim.setDown(false); fxSim.setStale(true);
        expect((await advance(c.d, p.id)).note).toBe('quote refused: fx_stale');
        fxSim.setStale(false);
        expect((await advance(c.d, p.id)).state).toBe('QUOTED');
      } finally { fxSim.setDown(false); fxSim.setStale(false); }
      const tiny = await create(1n); await submit(tiny);
      await advance(c.d, tiny.id);
      expect((await advance(c.d, tiny.id)).note).toBe('quote refused: amount_too_small');
    });
    it('a quote that expires needs a new quote AND a fresh approval', async () => {
      const c = ctx();
      const { p } = await toAwaiting(c);
      const first = (await getPayment(db, p.id)).quoteId;
      c.setNow(6 * 60_000); // quotes live 5 minutes
      expect((await advance(c.d, p.id)).state).toBe('EXPIRED');
      const q2 = await requote(c.d, p.id);
      const again = await getPayment(db, p.id);
      expect(again.state).toBe('QUOTED');
      expect(again.quoteId).toBe(q2.id); expect(q2.id).not.toBe(first);
      expect(again.approverId).toBeNull();                       // the old approval does not carry over
      await expect(db.query("UPDATE payment SET state='AWAITING_FUNDS' WHERE id=$1", [p.id])).rejects.toThrow(/illegal payment transition/);
      expect((await approve(p)).value.state).toBe('APPROVED');   // fresh approval, possibly by someone else
    });
    it('uses the fee in force, and a fee change needs two different administrators', async () => {
      const id = await enterFee(db, admin1, { bps: 15, sourceCountry: 'KE', destinationCountry: 'UG', validFrom: new Date(Date.now() - 1000) });
      expect(await currentFeeBps(db, 'KE', 'UG', new Date())).toBe(35);               // unconfirmed: not used
      await expect(confirmFee(db, admin1, id)).rejects.toThrow();                     // same person: refused by the database
      await confirmFee(db, admin2, id);
      expect(await currentFeeBps(db, 'KE', 'UG', new Date())).toBe(15);               // corridor-specific beats the default
      expect(await currentFeeBps(db, 'UG', 'KE', new Date())).toBe(35);
      expect(await currentFeeBps(db, 'KE', 'UG', new Date(Date.now() - 86_400_000 * 365 * 5))).toBeNull(); // before any fee: no quote
      await expect(db.query('UPDATE fee_schedule SET bps = 1 WHERE id = $1', [id])).rejects.toThrow(/immutable/);
    });
  });

  // ------------------------------------------------------------ failure cases end in a defined state with balanced books
  describe('scenario 1: the buyer pays the wrong amount', () => {
    it('holds the payment, keeps the money in customer funds, and refunds exactly what arrived', async () => {
      const c = ctx(); const before = await snapshot();
      const { p, ref } = await toAwaiting(c);
      c.ug.buyerPays(ref, money(A - 1000n, 'UGX')); await deliver(c, c.ug);
      expect(await state(p.id)).toBe('ON_HOLD');
      expect(await exceptions(p.id)).toContain('amount_mismatch');
      expect(await bal('customer_funds:UGX') - before.funds).toBe(-(A - 1000n));       // received money is recorded, not lost
      await expect(transitionPaymentAs(db, compliance, { paymentId: p.id, to: 'AWAITING_FUNDS', idempotencyKey: 'x1' })).rejects.toThrow(); // cannot resume with wrong funds
      await transitionPaymentAs(db, compliance, { paymentId: p.id, to: 'REFUND_PENDING', idempotencyKey: 'x2', reason: 'wrong amount' });
      await advance(c.d, p.id); c.ug.settleAll(); await deliver(c, c.ug);
      expect(await state(p.id)).toBe('REFUNDED');
      expect((await snapshot())).toEqual(before);                                       // everything back where it started
      expect((await netByAccount(p.id)).every((r) => r.net === '0')).toBe(true);
      expect(c.ke.calls.payout).toBe(0);                                                // nothing was ever paid out
      await healthyBooks();
    });
  });

  describe('scenario 2: funds arrive after the quote expired', () => {
    it('expires the payment and refunds the late funds (never pays out on a stale quote)', async () => {
      const c = ctx(); const before = await snapshot();
      const { p, ref } = await toAwaiting(c);
      c.setNow(10 * 60_000);
      expect((await advance(c.d, p.id)).state).toBe('EXPIRED');
      c.ug.buyerPays(ref, money(A, 'UGX')); await deliver(c, c.ug);
      expect(await state(p.id)).toBe('REFUND_PENDING');
      expect(await exceptions(p.id)).toContain('late_funds');
      await advance(c.d, p.id); c.ug.settleAll(); await deliver(c, c.ug);
      expect(await state(p.id)).toBe('REFUNDED');
      expect(await snapshot()).toEqual(before); expect(c.ke.calls.payout).toBe(0);
      await healthyBooks();
    });
    it('also when the funds event itself is stamped after expiry and nobody had expired the payment yet', async () => {
      const c = ctx();
      const { p, ref } = await toAwaiting(c);
      c.setNow(10 * 60_000);
      c.ug.buyerPays(ref, money(A, 'UGX')); await deliver(c, c.ug);
      expect(await state(p.id)).toBe('REFUND_PENDING');
      expect((await netByAccount(p.id)).some((r) => r.code === 'customer_funds:UGX' && r.net === String(-A))).toBe(true);
    });
  });

  describe('scenario 3: the payout times out, then turns out to have succeeded', () => {
    it('resolves by asking the partner and never pays twice', async () => {
      const c = ctx(); c.ke.next('timeout_after');
      const { p, ref } = await toAwaiting(c);
      c.ug.buyerPays(ref, money(A, 'UGX')); await deliver(c, c.ug);
      await advanceUntilStable(c.d, p.id);
      expect(await state(p.id)).toBe('PAID');
      expect(c.ke.calls.payout).toBe(1); expect(c.ke.moved.payout).toBe(1);             // asked once, paid once
      expect(await deliver(c, c.ke)).toEqual(['applied']);                              // the late webhook changes nothing
      expect(await state(p.id)).toBe('PAID');
      await healthyBooks();
    });
    it('when the partner never saw the request: stays unknown, is NOT blindly retried, and ops can declare it failed with evidence', async () => {
      const c = ctx(); c.ke.next('timeout_before');
      const { p, ref } = await toAwaiting(c); const before = await snapshot();
      c.ug.buyerPays(ref, money(A, 'UGX')); await deliver(c, c.ug);
      await advanceUntilStable(c.d, p.id);
      expect(await state(p.id)).toBe('PAYOUT_UNKNOWN');
      for (let i = 0; i < 3; i++) await advance(c.d, p.id);
      expect(c.ke.calls.payout).toBe(1);                                                // no blind retry, however often we look
      expect(await exceptions(p.id)).toContain('payout_unknown');
      await expect(opsDeclareUnknownPayoutFailed(c.d, w.maker, p.id, 'partner confirmed no payment in writing')).rejects.toThrow();
      await expect(opsDeclareUnknownPayoutFailed(c.d, ops, p.id, 'short')).rejects.toThrow(/evidence/);
      await opsDeclareUnknownPayoutFailed(c.d, ops, p.id, 'partner confirmed by email that no payment was made');
      await advanceUntilStable(c.d, p.id); c.ug.settleAll(); await advanceUntilStable(c.d, p.id);
      expect(await state(p.id)).toBe('REFUNDED');
      expect((await db.query("SELECT state FROM reservation WHERE payment_id=$1", [p.id])).rows.every((r) => r.state === 'released')).toBe(true);
      expect(await snapshot()).toEqual(before);
      await healthyBooks();
    });
    it('a payout the partner pays in a DIFFERENT amount stays unknown with an exception, and posts nothing', async () => {
      const c = ctx(); c.ke.next('wrong_amount');
      const { p, ref } = await toAwaiting(c);
      c.ug.buyerPays(ref, money(A, 'UGX')); await deliver(c, c.ug);
      await advanceUntilStable(c.d, p.id); await deliver(c, c.ke);
      expect(await state(p.id)).toBe('PAYOUT_UNKNOWN');
      expect(await exceptions(p.id)).toContain('payout_amount_mismatch');
      expect((await db.query("SELECT 1 FROM journal WHERE idempotency_key = $1", [`payout:${p.id}`])).rowCount).toBe(0);
      await healthyBooks();
    });
  });

  describe('scenario 4: the same webhook delivered five times', () => {
    it('acts once, for the collection and for the payout', async () => {
      const c = ctx(); c.ke.next('duplicate_webhook');
      const { p, ref } = await toAwaiting(c);
      c.ug.buyerPays(ref, money(A, 'UGX'), 5);
      expect(await deliver(c, c.ug)).toEqual(['applied', 'duplicate', 'duplicate', 'duplicate', 'duplicate']);
      expect((await db.query("SELECT count(*)::int AS n FROM journal WHERE idempotency_key LIKE $1", [`receipt:%`])).rows[0].n).toBeGreaterThan(0);
      await advanceUntilStable(c.d, p.id);
      expect(await state(p.id)).toBe('PAID');
      expect((await deliver(c, c.ke)).filter((s) => s === 'duplicate')).toHaveLength(4);
      expect((await db.query('SELECT count(*)::int AS n FROM journal WHERE payment_id=$1', [p.id])).rows[0].n).toBe(2); // one receipt, one payout
      await healthyBooks();
    });
    it('funds found by polling and then reported again by webhook are posted once', async () => {
      const c = ctx(); const before = await snapshot();
      const { p, ref } = await toAwaiting(c);
      c.ug.buyerPays(ref, money(A, 'UGX'));                      // the webhook is held back; the poll finds the funds first
      expect((await advance(c.d, p.id)).note).toBe('funds found by poll');
      expect(await state(p.id)).toBe('FUNDED');
      expect(await deliver(c, c.ug)).toEqual(['applied']);        // the late webhook is recognised as already done
      expect((await db.query("SELECT count(*)::int AS n FROM journal WHERE payment_id=$1 AND idempotency_key LIKE 'receipt:%'", [p.id])).rows[0].n).toBe(1);
      expect(await bal('customer_funds:UGX') - before.funds).toBe(-A);   // not -2A
      expect(await exceptions(p.id)).toEqual([]);                        // a duplicate report is not an incident
      await healthyBooks();
    });
    it('rejects a webhook with a bad signature and records nothing', async () => {
      const c = ctx(); const n0 = (await db.query('SELECT count(*)::int AS n FROM webhook_event')).rows[0].n;
      const forged = c.ug.forge({ eventId: 'evil', type: 'collection.received', externalRef: 'x', amount: { amount: '1', currency: 'UGX' }, occurredAt: new Date().toISOString(), sequence: 1 });
      await expect(handleWebhook(c.d, 'sim-bank-ug', forged.headers, forged.body)).rejects.toThrow(/signature/);
      expect((await db.query('SELECT count(*)::int AS n FROM webhook_event')).rows[0].n).toBe(n0);
    });
  });

  describe('out-of-order delivery', () => {
    it('keeps a funds webhook that arrives before we know the collection reference, and applies it once we catch up', async () => {
      const c = ctx(); c.ug.next('timeout_after');                                      // the partner created the collection; our response was lost
      const p = await toQuoted(c); await approve(p);
      await advance(c.d, p.id);
      expect(await state(p.id)).toBe('AWAITING_FUNDS');
      expect((await db.query("SELECT external_ref FROM rail_transfer WHERE payment_id=$1 AND kind='collection'", [p.id])).rows[0].external_ref).toBeNull();
      c.ug.buyerPays(c.ug.refFor(`collection:${p.id}`)!, money(A, 'UGX'));
      expect(await deliver(c, c.ug)).toEqual(['deferred']);                              // arrived early: stored, not applied
      await advance(c.d, p.id);                                                          // we re-send with the SAME key and learn the reference
      expect(c.ug.moved.collection).toBeGreaterThanOrEqual(1);
      const r = await sweep(c.d, { only: [p.id] });
      expect(r.webhooksApplied).toBe(1);
      expect((await db.query("SELECT processed_at FROM webhook_event WHERE processed_at IS NULL")).rowCount).toBe(0);
      expect(['FUNDED', 'RESERVED', 'PAYOUT_INSTRUCTED']).toContain(await state(p.id));
    });
  });

  describe('scenario 10: the worker crashes between the commit and the external call', () => {
    it('payout: the restarted worker repeats the call with the same key, and the partner pays once', async () => {
      const c = ctx({ hook: (pt) => { if (pt === 'after-instruct-commit') throw new Error('process died'); } });
      const { p, ref } = await toAwaiting(c);
      c.ug.buyerPays(ref, money(A, 'UGX')); await deliver(c, c.ug);
      await expect(advanceUntilStable(c.d, p.id)).rejects.toThrow('process died');
      expect(await state(p.id)).toBe('PAYOUT_INSTRUCTED');                              // committed intent...
      expect(c.ke.calls.payout).toBe(0);                                                // ...but nothing was sent
      const restarted = { ...c.d }; delete (restarted as { hook?: unknown }).hook;
      await advanceUntilStable(restarted, p.id);
      expect(c.ke.moved.payout).toBe(1);
      c.ke.settleAll(); await deliver(c, c.ke);
      expect(await state(p.id)).toBe('PAID');
      await advance(restarted, p.id); await advance(restarted, p.id);
      expect(c.ke.moved.payout).toBe(1);                                                // still exactly once
      await healthyBooks();
    });
    it('collection: the same, for the instruction to collect funds', async () => {
      const c = ctx({ hook: (pt) => { if (pt === 'after-collection-commit') throw new Error('process died'); } });
      const p = await toQuoted(c); await approve(p);
      await expect(advance(c.d, p.id)).rejects.toThrow('process died');
      expect(c.ug.calls.collection).toBe(0);
      const restarted = { ...c.d }; delete (restarted as { hook?: unknown }).hook;
      await advance(restarted, p.id); await advance(restarted, p.id);
      expect(c.ug.moved.collection).toBe(1);
      expect(c.ug.refFor(`collection:${p.id}`)).toBeDefined();
    });
  });

  describe('other failure cases', () => {
    it('a partner that rejects the payout leads to a refund, with a released reservation and balanced books', async () => {
      const c = ctx(); c.ke.next('reject'); const before = await snapshot();
      const { p, ref } = await toAwaiting(c);
      c.ug.buyerPays(ref, money(A, 'UGX')); await deliver(c, c.ug);
      await advanceUntilStable(c.d, p.id); c.ug.settleAll(); await advanceUntilStable(c.d, p.id);
      expect(await state(p.id)).toBe('REFUNDED');
      expect(await snapshot()).toEqual(before);
      expect((await db.query("SELECT state FROM reservation WHERE payment_id=$1", [p.id])).rows[0].state).toBe('released');
      await healthyBooks();
    });
    it('a refund that times out is retried with the same key and refunds once', async () => {
      const c = ctx(); c.ke.next('reject');
      const { p, ref } = await toAwaiting(c);
      c.ug.buyerPays(ref, money(A, 'UGX')); await deliver(c, c.ug);
      await advanceUntilStable(c.d, p.id);
      expect(await state(p.id)).toBe('REFUND_PENDING');
      c.ug.next('timeout_after');
      await advance(c.d, p.id); await advance(c.d, p.id);
      c.ug.settleAll(); await advanceUntilStable(c.d, p.id);
      expect(await state(p.id)).toBe('REFUNDED');
      expect(c.ug.moved.refund).toBe(1);
      await healthyBooks();
    });
    it('a compliance hit during screening holds the payment before any quote exists', async () => {
      const c = ctx({ rescreenAfterSeconds: 0 }); c.d.screening = new ScreeningSimulator(); (c.d.screening as ScreeningSimulator).forceNext('clear', 'hit');   // always ask, never reuse a recent answer
      const p = await create(); await submit(p);
      const r = await advanceUntilStable(c.d, p.id);
      expect(r.state).toBe('ON_HOLD'); expect(await exceptions(p.id)).toContain('screening_hit');
      expect((await getPayment(db, p.id)).quoteId).toBeNull();
      await db.query("INSERT INTO screening_result (subject_type, subject_id, provider, outcome, reviewed_by) VALUES ('beneficiary',$1,'manual','clear','compliance-1')", [w.beneficiaryId]);
    });
    it('a recent clear screening is reused instead of asked again; a stale one is asked afresh', async () => {
      const c = ctx(); const s = new ScreeningSimulator(); c.d.screening = s;
      const p = await create(); await submit(p); await advance(c.d, p.id);                      // SUBMITTED -> SCREENING
      await advance(c.d, p.id); const first = s.callCount;                                      // screens both parties (or reuses the world's recent result), then quotes
      const p2 = await create(); await submit(p2); await advance(c.d, p2.id); await advance(c.d, p2.id);
      expect(s.callCount).toBe(first);                                                          // the same organisation and recipient were cleared moments ago: no new call
      const c2 = ctx({ rescreenAfterSeconds: 0 }); const s2 = new ScreeningSimulator(); c2.d.screening = s2;
      const p3 = await create(); await submit(p3); await advance(c2.d, p3.id); await advance(c2.d, p3.id);
      expect(s2.callCount).toBe(2);                                                             // window of zero: both parties asked again
    });
    it('a screening provider that gives no answer blocks quoting instead of passing', async () => {
      const c = ctx({ rescreenAfterSeconds: 0 }); const s = new ScreeningSimulator(); s.forceNext('timeout'); c.d.screening = s;
      const p = await create(); await submit(p);
      await advance(c.d, p.id);
      const r = await advance(c.d, p.id);
      expect(r).toMatchObject({ state: 'SCREENING', progressed: false });
      expect((await getPayment(db, p.id)).quoteId).toBeNull();
      // the outage blocks payments but does not suspend the customer, and the next sweep heals it
      expect((await db.query('SELECT kyb_status, screening_status FROM organisation WHERE id=$1', [w.orgId])).rows[0]).toEqual({ kyb_status: 'verified', screening_status: 'unknown' });
      await sweep(c.d);
      expect((await db.query('SELECT kyb_status, screening_status FROM organisation WHERE id=$1', [w.orgId])).rows[0]).toEqual({ kyb_status: 'verified', screening_status: 'clear' });
    });
  });

  describe('scenario 7: policy changes between quote and instruction', () => {
    it('blocks the instruction without sending anything, and proceeds once policy allows again', async () => {
      const c = ctx(); const p = await toReserved(c);
      await db.query("UPDATE corridor SET enabled=false WHERE source_country='UG' AND destination_country='KE'");
      try {
        const r = await advance(c.d, p.id);
        expect(r).toMatchObject({ state: 'RESERVED', progressed: false, note: 'blocked by policy' });
        expect(c.ke.calls.payout).toBe(0);
        expect(await exceptions(p.id)).toContain('policy_blocked');
      } finally { await db.query("UPDATE corridor SET enabled=true WHERE source_country='UG' AND destination_country='KE'"); }
      expect((await advance(c.d, p.id)).state).toBe('PAYOUT_INSTRUCTED');
      expect(c.ke.calls.payout).toBe(1);
    });
    it('scenario 5: a sanctions match after funding holds the payment at the instruction gate, then refunds', async () => {
      const c = ctx(); const p = await toReserved(c);
      await db.query("INSERT INTO screening_result (subject_type, subject_id, provider, outcome) VALUES ('beneficiary',$1,'simulator','hit')", [w.beneficiaryId]);
      try {
        expect((await advance(c.d, p.id)).state).toBe('ON_HOLD');
        expect(c.ke.calls.payout).toBe(0);
        await transitionPaymentAs(db, compliance, { paymentId: p.id, to: 'REFUND_PENDING', idempotencyKey: `r-${p.id}` });
        await advance(c.d, p.id); c.ug.settleAll(); await advanceUntilStable(c.d, p.id);
        expect(await state(p.id)).toBe('REFUNDED');
        expect((await db.query("SELECT state FROM reservation WHERE payment_id=$1", [p.id])).rows[0].state).toBe('released');
      } finally { await db.query("INSERT INTO screening_result (subject_type, subject_id, provider, outcome, reviewed_by) VALUES ('beneficiary',$1,'manual','clear','compliance-1')", [w.beneficiaryId]); }
      await healthyBooks();
    });
  });

  // ------------------------------------------------------------ scenario 6 and pool rules
  describe('scenario 6: the destination pool runs short with payments queued', () => {
    const KE = async () => (await db.query("SELECT id FROM pool_account WHERE partner_ref='sim-bank-ke' AND currency='KES'")).rows[0].id as string;
    const moveFromPool = async (amount: bigint, back = false) => {
      const pool = await db.query("SELECT a.id FROM ledger_account a WHERE a.code='pool:sim-bank-ke:KES'"); const susp = await createAccount(db, 'suspense:KES', 'KES', 'suspense');
      await withTransaction(db, (tx) => postJournal(tx, { idempotencyKey: `shift-${Math.random()}`, description: 'test liquidity shift', entries: [
        { accountId: pool.rows[0].id, currency: 'KES', amount: back ? amount : -amount }, { accountId: susp, currency: 'KES', amount: back ? -amount : amount }] }));
    };
    it('queues funded payments FIFO, serves them as liquidity returns, and stops quoting when short', async () => {
      const c = ctx(); const avail = await poolAvailableAmount(db, await KE());
      const target = DEST + DEST / 10n;                                // room for exactly one payout
      await moveFromPool(avail - target);
      try {
        const fund = async () => { const { p, ref } = await toAwaiting(c); return { p, ref }; };
        const a = await fund(), b = await fund(), cc = await fund();
        c.ug.buyerPays(a.ref, money(A, 'UGX')); await deliver(c, c.ug); await advance(c.d, a.p.id);
        expect(await state(a.p.id)).toBe('RESERVED');
        c.ug.buyerPays(b.ref, money(A, 'UGX')); await deliver(c, c.ug); await advance(c.d, b.p.id);
        c.ug.buyerPays(cc.ref, money(A, 'UGX')); await deliver(c, c.ug); await advance(c.d, cc.p.id);
        expect(await state(b.p.id)).toBe('FUNDED'); expect(await state(cc.p.id)).toBe('FUNDED');   // queued, funds safe
        expect(await exceptions(b.p.id)).toContain('liquidity_short');
        // new quotes in this direction stop while the pool cannot cover them
        const q = await create(); await submit(q);
        await advance(c.d, q.id);
        expect((await advance(c.d, q.id)).note).toBe('quote refused: liquidity_short');
        // liquidity returns, enough for one more: the earlier-funded payment is served first
        await moveFromPool(DEST + DEST / 20n, true);
        await sweep(c.d, { only: [b.p.id, cc.p.id] });
        expect(await state(b.p.id)).toBe('RESERVED'); expect(await state(cc.p.id)).toBe('FUNDED');
        expect(await poolAvailableAmount(db, await KE())).toBeGreaterThanOrEqual(0n);
        // and quoting resumes once there is room (after the queue is served)
        await moveFromPool(DEST * 3n, true);
        expect((await advance(c.d, q.id)).state).toBe('QUOTED');
        await moveFromPool(DEST * 3n);
      } finally {
        await db.query("UPDATE reservation SET state='released' WHERE state='active'");
        const now = await poolAvailableAmount(db, await KE());
        if (now < avail) await moveFromPool(avail - now, true);
      }
      await healthyBooks();
    });
    it('releases a reservation that lapsed unused, but never one backing a payout already in flight', async () => {
      const c = ctx({ reservationTtlSeconds: 1 });
      const lapsing = await toReserved(c);
      const { p: flying, ref } = await toAwaiting(c); c.ug.buyerPays(ref, money(A, 'UGX')); await deliver(c, c.ug); await advanceUntilStable(c.d, flying.id);
      expect(await state(flying.id)).toBe('PAYOUT_INSTRUCTED');
      c.setNow(60_000);
      const r = await sweep(c.d, { only: [lapsing.id, flying.id] });
      expect(r.reservationsReleased).toBe(1);
      expect((await db.query("SELECT state FROM reservation WHERE payment_id=$1", [flying.id])).rows[0].state).toBe('active');
      expect((await db.query("SELECT state FROM reservation WHERE payment_id=$1 ORDER BY created_at", [lapsing.id])).rows.map((x) => x.state)).toContain('released');
      // the lapsed one re-reserves before it is instructed (R4), and is not paid without liquidity held
      expect((await advance(c.d, lapsing.id)).state).toBe('PAYOUT_INSTRUCTED');
      expect((await db.query("SELECT count(*)::int AS n FROM reservation WHERE payment_id=$1 AND state='active'", [lapsing.id])).rows[0].n).toBe(1);
      c.ke.settleAll(); await deliver(c, c.ke);
      expect(await state(flying.id)).toBe('PAID'); expect(await state(lapsing.id)).toBe('PAID');
    });
  });

  // ------------------------------------------------------------ the database refuses what the application must never do
  describe('database backstops', () => {
    const toAwaitingFunds = async () => { const c = ctx(); const { p } = await toAwaiting(c); return p; };
    it('R4: FUNDED needs confirmed funds in the full amount', async () => {
      const p = await toAwaitingFunds();
      await expect(db.query("UPDATE payment SET state='FUNDED' WHERE id=$1", [p.id])).rejects.toThrow(/R4: funding is not confirmed/);
      await db.query('UPDATE payment SET funds_received_at = now(), received_amount = $2 WHERE id=$1', [p.id, (A - 1n).toString()]);
      await expect(db.query("UPDATE payment SET state='FUNDED' WHERE id=$1", [p.id])).rejects.toThrow(/R4: funding is not confirmed/);
      await expect(db.query('UPDATE payment SET received_amount = $2 WHERE id=$1', [p.id, A.toString()])).rejects.toThrow(/recorded once/);
    });
    it('a payment is quoted only with a live quote of its own, and approval cannot outlive its quote', async () => {
      const c = ctx(); const p1 = await toQuoted(c); const p2 = await create(); await submit(p2); await db.query("UPDATE payment SET state='SCREENING' WHERE id=$1", [p2.id]);
      await expect(db.query("UPDATE payment SET state='QUOTED', quote_id = $2 WHERE id=$1", [p2.id, (await getPayment(db, p1.id)).quoteId])).rejects.toThrow(/live quote of its own/);
      await expect(db.query("UPDATE payment SET state='QUOTED' WHERE id=$1", [p2.id])).rejects.toThrow(/live quote/);
      await expect(db.query("UPDATE payment SET quote_id = $2 WHERE id=$1", [p1.id, (await getPayment(db, p1.id)).quoteId])).resolves.toBeDefined(); // unchanged is fine
      await expect(db.query('UPDATE quote SET dest_amount = dest_amount + 1')).rejects.toThrow(/append-only/);
    });
    it('a transfer that reached a final state cannot be flipped; its identity and reference are fixed', async () => {
      const c = ctx(); const p = await toPaid(c);
      await expect(db.query("UPDATE rail_transfer SET state='failed' WHERE payment_id=$1 AND kind='payout'", [p.id])).rejects.toThrow(/already succeeded/);
      await expect(db.query("UPDATE rail_transfer SET external_ref='other' WHERE payment_id=$1 AND kind='payout'", [p.id])).rejects.toThrow(/set once/);
      await expect(db.query("UPDATE rail_transfer SET amount = 1 WHERE payment_id=$1 AND kind='payout'", [p.id])).rejects.toThrow(/immutable/);
      await expect(db.query('DELETE FROM rail_transfer WHERE payment_id=$1', [p.id])).rejects.toThrow(/never deleted/);
    });
    it('a conflicting late webhook becomes an ops exception, not a silent flip of a paid payment', async () => {
      const c = ctx(); const p = await toPaid(c);
      const ref = (await db.query("SELECT external_ref FROM rail_transfer WHERE payment_id=$1 AND kind='payout'", [p.id])).rows[0].external_ref as string;
      await db.query("INSERT INTO webhook_event (adapter_key, event_id, payload) VALUES ('sim-bank-ke', $1, $2)", ['conflict-1', JSON.stringify({ eventId: 'conflict-1', type: 'payout.failed', externalRef: ref, occurredAt: new Date().toISOString(), sequence: 99, amount: null })]);
      await sweep(c.d, { only: [p.id] });
      await sweep(c.d);
      expect(await state(p.id)).toBe('PAID');
      expect(await exceptions(p.id)).toContain('conflicting_event');
    });
    it('a payment cannot be reconciled-over or re-paid: PAID has no way back to payout states', async () => {
      const c = ctx(); const p = await toPaid(c);
      await expect(db.query("UPDATE payment SET state='PAYOUT_INSTRUCTED' WHERE id=$1", [p.id])).rejects.toThrow(/illegal payment transition/);
      await advance(c.d, p.id); await advance(c.d, p.id);
      expect(c.ke.calls.payout).toBe(1);
    });
  });

  // ------------------------------------------------------------ whole-book check
  it('after everything above, every journal balances, stored balances match a rebuild, and the audit chain holds', async () => {
    await healthyBooks();
    const stuck = (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM journal j WHERE NOT EXISTS (SELECT 1 FROM entry e WHERE e.journal_id=j.id)")).rows[0]!.n;
    expect(stuck).toBe(0);
  });
});
