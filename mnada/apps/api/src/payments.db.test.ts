import fc from 'fast-check';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { canTransition, IllegalTransitionError, PAYMENT_STATES, TRANSITIONS, type PaymentState } from '@mnada/domain';
import { money } from '@mnada/shared';
import { verifyAuditChain } from './audit.js';
import { withTransaction } from './db.js';
import { IdempotencyConflictError } from './idempotency.js';
import { createAccount, createPool, postJournal, reserve, releaseReservation } from './ledger.js';
import { ack, claim, MAX_ATTEMPTS, nack, processBatch } from './outbox.js';
import { approvePayment, createPayment, getPayment, transitionPayment, VersionConflictError, type PaymentView } from './payments.js';
import { createTestDb, TEST_DB_URL } from './test-db.js';
import { fundIt, makeWorld, quoteIt, seedOnce, type World } from './test-fixtures.js';

const actor = { id: 'u1', role: 'mnada_operations' };
let n = 0;
const key = (p = 'k') => `${p}-${++n}-${process.pid}`;

describe.skipIf(!TEST_DB_URL)('payments, idempotency and outbox (database)', () => {
  let db: pg.Pool; let drop: () => Promise<void>; let w: World;
  beforeAll(async () => { ({ pool: db, drop } = await createTestDb()); await seedOnce(db); w = await makeWorld(db); });
  afterAll(async () => { await drop(); });

  const count = async (table: string, where = 'true') => Number((await db.query(`SELECT count(*) AS c FROM ${table} WHERE ${where}`)).rows[0].c);
  const mkReq = (amount: bigint, idempotencyKey: string) => ({
    principal: w.maker, organisationId: w.orgId, beneficiaryId: w.beneficiaryId, amount: money(amount, 'UGX'),
    sourceCountry: 'UG', destinationCountry: 'KE', rail: 'local_netting' as const, idempotencyKey });
  const newPayment = async (amount = 1000n): Promise<PaymentView> => (await createPayment(db, mkReq(amount, key('create')))).value;
  // Drives one move the way the real system does: quote through the quote service, approve through maker-checker,
  // and record received funds before FUNDED.
  const drive = async (cur: PaymentView, s: PaymentState): Promise<PaymentView> => {
    if (s === 'QUOTED' && (cur.state === 'SCREENING' || cur.state === 'EXPIRED')) { await quoteIt(db, cur.id); return getPayment(db, cur.id); }
    if (s === 'APPROVED' && cur.state === 'QUOTED') return (await approvePayment(db, w.approver, { paymentId: cur.id, idempotencyKey: key('t') })).value;
    if (s === 'FUNDED') await fundIt(db, cur.id);
    return (await transitionPayment(db, { paymentId: cur.id, to: s, actor, idempotencyKey: key('t') })).value;
  };
  const go = async (p: PaymentView, ...to: PaymentState[]): Promise<PaymentView> => {
    let cur = p;
    for (const s of to) cur = await drive(cur, s);
    return cur;
  };
  const withReservation = async (paymentId: string, amount = 500n) => {
    const pl = await createPool(db, key('partner'), 'KES');
    const src = await createAccount(db, key('src'), 'KES', 'payable');
    await withTransaction(db, (tx) => postJournal(tx, { idempotencyKey: key('fund'), description: 'f', entries: [{ accountId: pl.ledgerAccountId, currency: 'KES', amount: 10_000n }, { accountId: src, currency: 'KES', amount: -10_000n }] }));
    return withTransaction(db, (tx) => reserve(tx, pl.id, paymentId, amount, new Date(Date.now() + 60_000)));
  };
  const toFunded = (p: PaymentView) => go(p, 'SUBMITTED', 'SCREENING', 'QUOTED', 'APPROVED', 'AWAITING_FUNDS', 'FUNDED');

  it('the SQL transition rules equal the TypeScript state machine', async () => {
    const rows = await db.query<{ from_state: string; to_state: string }>('SELECT from_state, to_state FROM payment_transition_rule');
    const sql = rows.rows.map((r) => `${r.from_state}>${r.to_state}`).sort();
    expect(sql).toEqual(TRANSITIONS.map(([a, b]) => `${a}>${b}`).sort());
  });

  it('runs the full lifecycle, writing one audit event and one outbox message per change', async () => {
    const before = { outbox: await count('outbox') };
    const p = await newPayment();
    const pool = await createPool(db, key('partner'), 'KES');
    const src = await createAccount(db, key('src'), 'KES', 'payable');
    await withTransaction(db, (tx) => postJournal(tx, { idempotencyKey: key('f'), description: 'f', entries: [{ accountId: pool.ledgerAccountId, currency: 'KES', amount: 900n }, { accountId: src, currency: 'KES', amount: -900n }] }));
    let cur = await toFunded(p);
    await withTransaction(db, (tx) => reserve(tx, pool.id, p.id, 500n, new Date(Date.now() + 60_000)));
    cur = await go(cur, 'RESERVED', 'PAYOUT_INSTRUCTED', 'PAID', 'RECONCILED');
    expect(cur.state).toBe('RECONCILED');
    expect(cur.version).toBe(11);
    expect(await count('audit_event', `entity_type='payment' AND entity_id='${p.id}'`)).toBe(11);
    expect(await count('outbox', `payload->>'paymentId'='${p.id}'`)).toBe(11);
    expect(before.outbox).toBeGreaterThanOrEqual(0);
    expect(await verifyAuditChain(db)).toBeNull();
  });

  it('illegal transitions throw and leave no trace', async () => {
    const p = await newPayment();
    const before = { audit: await count('audit_event'), outbox: await count('outbox') };
    await expect(transitionPayment(db, { paymentId: p.id, to: 'PAID', actor, idempotencyKey: key() })).rejects.toBeInstanceOf(IllegalTransitionError);
    expect((await getPayment(db, p.id)).state).toBe('DRAFT');
    expect(await count('audit_event')).toBe(before.audit);
    expect(await count('outbox')).toBe(before.outbox);
  });

  it('the database refuses illegal transitions even when the application is bypassed', async () => {
    const p = await newPayment();
    await expect(db.query("UPDATE payment SET state='PAID' WHERE id=$1", [p.id])).rejects.toThrow(/illegal payment transition DRAFT -> PAID/);
    await expect(db.query("UPDATE payment SET amount=1 WHERE id=$1", [p.id])).rejects.toThrow(/immutable/);
    await expect(db.query('DELETE FROM payment WHERE id=$1', [p.id])).rejects.toThrow(/never deleted/);
    await expect(db.query("INSERT INTO payment (organisation_id, maker_id, amount, currency, source_country, destination_country, idempotency_key, state) VALUES ($1,'m',1,'UGX','UG','KE',$2,'PAID')", [w.orgId, key()])).rejects.toThrow(/start in DRAFT/);
  });

  it('R4: no RESERVED or PAYOUT_INSTRUCTED without an active reservation', async () => {
    const p = await toFunded(await newPayment());
    await expect(go(p, 'RESERVED')).rejects.toThrow(/R4/);
    const r = await withReservation(p.id);
    const reserved = await go(p, 'RESERVED');
    // releasing the hold (e.g. expiry) before instruction blocks the payout
    await withTransaction(db, (tx) => releaseReservation(tx, r.id, 'expired'));
    await expect(go(reserved, 'PAYOUT_INSTRUCTED')).rejects.toThrow(/R4/);
  });

  it('nothing to refund unless the payment was funded', async () => {
    const p = await go(await newPayment(), 'SUBMITTED', 'SCREENING', 'ON_HOLD');
    await expect(go(p, 'REFUND_PENDING')).rejects.toThrow(IllegalTransitionError);
    await expect(db.query("UPDATE payment SET state='REFUND_PENDING' WHERE id=$1", [p.id])).rejects.toThrow(/before funding|never funded/);
  });

  it('scenario 5: sanctions match after funding but before payout goes hold -> refund, never reject or pay', async () => {
    const p = await toFunded(await newPayment());
    await withReservation(p.id);
    const reserved = await go(p, 'RESERVED');
    const held = await go(reserved, 'ON_HOLD');
    expect(held.heldFrom).toBe('RESERVED');
    await expect(go(held, 'REJECTED')).rejects.toThrow(IllegalTransitionError);
    await expect(db.query("UPDATE payment SET state='REJECTED' WHERE id=$1", [p.id])).rejects.toThrow(/refund/);
    await expect(go(held, 'APPROVED')).rejects.toThrow(IllegalTransitionError);
    expect((await go(held, 'REFUND_PENDING', 'REFUNDED')).state).toBe('REFUNDED');
  });

  it('a released hold returns to where it began', async () => {
    const p = await go(await newPayment(), 'SUBMITTED', 'SCREENING', 'QUOTED', 'ON_HOLD');
    await expect(go(p, 'SCREENING')).rejects.toThrow();
    const back = await go(p, 'QUOTED');
    expect(back.state).toBe('QUOTED');
    expect(back.heldFrom).toBeNull();
  });

  it('an expired quote needs a new quote and fresh approval', async () => {
    const p = await go(await newPayment(), 'SUBMITTED', 'SCREENING', 'QUOTED', 'APPROVED', 'AWAITING_FUNDS', 'EXPIRED');
    await expect(go(p, 'AWAITING_FUNDS')).rejects.toThrow();
    await expect(go(p, 'APPROVED')).rejects.toThrow();
    expect((await go(p, 'QUOTED', 'APPROVED')).state).toBe('APPROVED');
  });

  it('PAYOUT_UNKNOWN resolves to PAID or PAYOUT_FAILED, then refund', async () => {
    const p = await toFunded(await newPayment());
    await withReservation(p.id);
    const unknown = await go(p, 'RESERVED', 'PAYOUT_INSTRUCTED', 'PAYOUT_UNKNOWN');
    await expect(go(unknown, 'PAYOUT_INSTRUCTED')).rejects.toThrow(IllegalTransitionError);
    expect((await go(unknown, 'PAID')).state).toBe('PAID');
    const p2 = await toFunded(await newPayment());
    await withReservation(p2.id);
    expect((await go(p2, 'RESERVED', 'PAYOUT_INSTRUCTED', 'PAYOUT_FAILED', 'REFUND_PENDING', 'REFUNDED')).state).toBe('REFUNDED');
  });

  it('optimistic concurrency rejects a stale version', async () => {
    const p = await newPayment();
    await go(p, 'SUBMITTED');
    await expect(transitionPayment(db, { paymentId: p.id, to: 'SCREENING', actor, idempotencyKey: key(), expectedVersion: p.version })).rejects.toBeInstanceOf(VersionConflictError);
  });

  describe('idempotency: replaying a request creates nothing new', () => {
    it('create replay returns the same payment with no new rows', async () => {
      const k = key('create'); const req = mkReq(77n, k);
      const a = await createPayment(db, req);
      const snap = { p: await count('payment'), audit: await count('audit_event'), out: await count('outbox'), idem: await count('idempotency_record') };
      const b = await createPayment(db, req);
      expect(b.replayed).toBe(true);
      expect(b.value).toEqual(a.value);
      expect({ p: await count('payment'), audit: await count('audit_event'), out: await count('outbox'), idem: await count('idempotency_record') }).toEqual(snap);
    });
    it('the same key with a different body is a conflict', async () => {
      const k = key('create');
      await createPayment(db, mkReq(5n, k));
      await expect(createPayment(db, mkReq(6n, k))).rejects.toBeInstanceOf(IdempotencyConflictError);
    });
    it('transition replay returns the stored result: version, audit and outbox unchanged', async () => {
      const p = await newPayment(); const k = key('t');
      const a = await transitionPayment(db, { paymentId: p.id, to: 'SUBMITTED', actor, idempotencyKey: k });
      const snap = { audit: await count('audit_event'), out: await count('outbox') };
      const b = await transitionPayment(db, { paymentId: p.id, to: 'SUBMITTED', actor, idempotencyKey: k });
      expect(b).toEqual({ value: a.value, replayed: true });
      expect((await getPayment(db, p.id)).version).toBe(2);
      expect({ audit: await count('audit_event'), out: await count('outbox') }).toEqual(snap);
    });
    it('five simultaneous duplicates create exactly one payment', async () => {
      const req = mkReq(10n, key('dup'));
      const results = await Promise.all(Array.from({ length: 5 }, () => createPayment(db, req)));
      expect(new Set(results.map((r) => r.value.id)).size).toBe(1);
      expect(results.filter((r) => !r.replayed)).toHaveLength(1);
      expect(await count('payment', `idempotency_key='${req.idempotencyKey}'`)).toBe(1);
    });
    it('a failed attempt rolls the key back so the caller can retry', async () => {
      const p = await newPayment(); const k = key('t');
      await expect(transitionPayment(db, { paymentId: p.id, to: 'PAID', actor, idempotencyKey: k })).rejects.toThrow();
      expect(await count('idempotency_record', `key='${k}'`)).toBe(0);
    });
  });

  describe('property: the database accepts exactly the legal moves', () => {
    it('matches the state machine over random attempt sequences', async () => {
      await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom(...PAYMENT_STATES), { maxLength: 25 }), async (targets) => {
        let cur = await newPayment();
        await withReservation(cur.id); // satisfies R4 so only the graph decides
        let accepted = 0;
        for (const to of targets) {
          const expected = canTransition(cur.state, to, { heldFrom: cur.heldFrom, fundsReceived: cur.fundsReceived });
          try {
            cur = await drive(cur, to);
            expect(expected).toBe(true);
            accepted++;
          } catch (e) {
            expect(e).toBeInstanceOf(IllegalTransitionError);
            expect(expected).toBe(false);
            if (to === 'FUNDED') cur = await getPayment(db, cur.id); // funds may have been recorded even though FUNDED was refused
          }
          expect((await getPayment(db, cur.id)).state).toBe(cur.state);
        }
        expect(await count('audit_event', `entity_type='payment' AND entity_id='${cur.id}'`)).toBe(accepted + 1);
        expect(cur.version).toBe(accepted + 1);
      }), { numRuns: 15 });
    }, 120_000);
  });

  describe('outbox', () => {
    const drain = async () => { for (;;) { const b = await claim(db, { limit: 100 }); if (!b.length) return; for (const m of b) await ack(db, m.id); } };

    it('delivers each message once, in order, and marks it processed', async () => {
      await drain();
      const p = await newPayment(); await go(p, 'SUBMITTED');
      const seen: string[] = [];
      const r = await processBatch(db, { 'payment.state_changed': async (m) => { seen.push(`${m.payload.from}>${m.payload.to}`); } });
      expect(r).toEqual({ done: 2, failed: 0 });
      expect(seen).toEqual(['null>DRAFT', 'DRAFT>SUBMITTED']);
      expect(await processBatch(db, { 'payment.state_changed': async () => { throw new Error('should not run'); } })).toEqual({ done: 0, failed: 0 });
    });
    it('retries with backoff, then dead-letters; unknown topics are not dropped', async () => {
      await drain();
      await withTransaction(db, async (tx) => { await tx.query("INSERT INTO outbox (topic, payload, dedupe_key) VALUES ('nobody.listens','{}',$1)", [key('d')]); });
      expect(await processBatch(db, {})).toEqual({ done: 0, failed: 1 });
      const row = (await db.query("SELECT attempts, last_error, available_at > now() AS delayed, dead_at FROM outbox WHERE topic='nobody.listens'")).rows[0];
      expect(row).toMatchObject({ attempts: 1, delayed: true, dead_at: null });
      expect(row.last_error).toMatch(/no handler/);
      for (let i = 0; i < MAX_ATTEMPTS; i++) {
        await db.query("UPDATE outbox SET available_at = now() - interval '1 second', locked_until = NULL WHERE topic='nobody.listens' AND dead_at IS NULL");
        await processBatch(db, {});
      }
      expect((await db.query("SELECT dead_at FROM outbox WHERE topic='nobody.listens'")).rows[0].dead_at).not.toBeNull();
    });
    it('scenario 10: a worker crash after claim (before ack) is recovered when the lock lapses', async () => {
      await drain();
      await newPayment();
      const first = await claim(db, { limit: 5, lockSeconds: 30 }); // worker A claims, then "crashes"
      expect(first.length).toBeGreaterThan(0);
      expect(await claim(db)).toEqual([]);                             // still locked: nobody else takes it
      await db.query("UPDATE outbox SET locked_until = now() - interval '1 second' WHERE processed_at IS NULL");
      const again = await claim(db);                                   // lock lapsed: worker B re-claims
      expect(again.map((m) => m.id)).toEqual(first.map((m) => m.id));
      expect(again[0]!.attempts).toBe(2);
    });
    it('two workers never claim the same message', async () => {
      await drain();
      for (let i = 0; i < 6; i++) await newPayment();
      const [a, b] = await Promise.all([claim(db, { limit: 4 }), claim(db, { limit: 4 })]);
      const ids = [...a, ...b].map((m) => m.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids.length).toBe(6);
    });
    it('duplicate dedupe keys are ignored', async () => {
      const k = key('dd');
      await withTransaction(db, async (tx) => { for (let i = 0; i < 3; i++) await tx.query("INSERT INTO outbox (topic, payload, dedupe_key) VALUES ('x','{}',$1) ON CONFLICT DO NOTHING", [k]); });
      expect(await count('outbox', `dedupe_key='${k}'`)).toBe(1);
    });
    it('nack on the first failure schedules a later retry (not immediate)', async () => {
      await drain();
      await withTransaction(db, async (tx) => { await tx.query("INSERT INTO outbox (topic, payload, dedupe_key) VALUES ('y','{}',$1)", [key('n')]); });
      const [m] = await claim(db);
      await nack(db, m!, 'boom');
      expect(await claim(db)).toEqual([]);
    });
  });
});
