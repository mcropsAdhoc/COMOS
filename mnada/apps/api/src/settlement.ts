import type { AdapterRegistry, AdapterStatus, FxRateProvider, PayoutRequest, ScreeningProvider, WebhookEvent } from '@mnada/adapters';
import { canTransition, type PaymentState } from '@mnada/domain';
import { type CurrencyCode, type Money, money } from '@mnada/shared';
import type pg from 'pg';
import { currencyAccounts, poolFor } from './accounts.js';
import { appendAudit } from './audit.js';
import { type Principal } from './auth.js';
import { requireRole } from './authz.js';
import { decryptJson, type KeyProvider } from './crypto.js';
import { type Db, withTransaction } from './db.js';
import { consumeReservation, InsufficientLiquidityError, postJournal, releaseReservation, reserve } from './ledger.js';
import { applyTransition, getPayment, PolicyDeniedError, recordFundsReceived, type PaymentView } from './payments.js';
import { loadQuote, quotePayment, QuoteRefusedError, type QuoteView } from './quotes.js';
import { screenSubject } from './screening.js';
import { settleResiduals } from './netting.js';

export interface SettlementDeps {
  db: Db;
  adapters: AdapterRegistry;
  fx: FxRateProvider;
  screening: ScreeningProvider;
  fieldKeys: KeyProvider;
  clock?: () => Date;
  quoteTtlSeconds?: number;
  /** A clear screening result younger than this is reused instead of asking the provider again (default 600). */
  rescreenAfterSeconds?: number;
  reservationTtlSeconds?: number;
  maxRateAgeSeconds?: number;
  /** A residual transfer is parked for review if the currency moves more than this since netting (default 100 bps). */
  fxToleranceBps?: number;
  /** A stablecoin leg is not sent, and one in flight raises an alert, if the token's price is further than this from 1 (default 50 bps). */
  /** Liquidity auction: how long bidding stays open (default 300 s), how far above the estimate a bid may be (default 100 bps), how long one provider has to answer (default 5 s). */
  auctionSeconds?: number;
  auctionReserveBps?: number;
  auctionBidTimeoutMs?: number;
  stablecoinMaxDepegBps?: number;
  /** A stablecoin leg that has not confirmed after this long is asked to cancel; only a confirmed cancel allows the bank fallback (default 900). */
  stablecoinConfirmSeconds?: number;
  /** Test seam: called at named points right after a commit and before an external call, so a test can simulate a crash there. */
  hook?: (point: 'after-collection-commit' | 'after-instruct-commit') => void;
}
export interface AdvanceResult { state: PaymentState; progressed: boolean; note?: string }

const SYS = { id: 'system', role: 'mnada_operations' };
const now = (d: SettlementDeps) => d.clock?.() ?? new Date();
/** The reference a payer quotes when paying the collection partner. One format, used for the instruction and shown to the customer. */
export const paymentReference = (paymentId: string): string => `MN-${paymentId.slice(0, 8)}`;
const key = (d: string, ...p: string[]) => [d, ...p].join(':');

// ---------------------------------------------------------------- helpers
async function raiseException(tx: pg.PoolClient, kind: string, paymentId: string | null, details: Record<string, unknown>, dedupeKey: string): Promise<void> {
  await tx.query('INSERT INTO ops_exception (kind, payment_id, details, dedupe_key) VALUES ($1,$2,$3,$4) ON CONFLICT (dedupe_key) DO NOTHING', [kind, paymentId, JSON.stringify(details), dedupeKey]);
}

/** Locks the payment and confirms it is still in the state the caller decided on; false = someone else moved it. */
async function lockIn(tx: pg.PoolClient, id: string, ...states: PaymentState[]): Promise<PaymentView | null> {
  const p = await getPayment(tx, id).catch(() => null);
  if (!p) return null;
  const l = await tx.query<{ state: string }>('SELECT state FROM payment WHERE id=$1 FOR UPDATE', [id]);
  return states.includes(l.rows[0]!.state as PaymentState) ? getPayment(tx, id) : null;
}

const sysTransition = (tx: pg.PoolClient, d: SettlementDeps, id: string, to: PaymentState, reason: string) =>
  applyTransition(tx, { paymentId: id, to, actor: SYS, idempotencyKey: key('sys', id, to), reason, now: now(d) });

interface Transfer { id: string; kind: 'collection' | 'payout' | 'refund'; adapterKey: string; idempotencyKey: string; externalRef: string | null; state: string; amount: Money; attempts: number }
const TCOLS = 'id, kind, adapter_key, idempotency_key, external_ref, state, amount, currency, attempts';
const toTransfer = (r: { id: string; kind: Transfer['kind']; adapter_key: string; idempotency_key: string; external_ref: string | null; state: string; amount: string; currency: CurrencyCode; attempts: number }): Transfer =>
  ({ id: r.id, kind: r.kind, adapterKey: r.adapter_key, idempotencyKey: r.idempotency_key, externalRef: r.external_ref, state: r.state, amount: money(BigInt(r.amount), r.currency.trim() as CurrencyCode), attempts: r.attempts });

async function getTransfer(q: pg.Pool | pg.PoolClient, paymentId: string, kind: Transfer['kind']): Promise<Transfer | null> {
  const r = await q.query(`SELECT ${TCOLS} FROM rail_transfer WHERE payment_id=$1 AND kind=$2`, [paymentId, kind]);
  return r.rows[0] ? toTransfer(r.rows[0]) : null;
}
/** Records intent. The deterministic idempotency key is what makes a retry after a crash safe. */
async function ensureTransfer(tx: pg.PoolClient, paymentId: string, kind: Transfer['kind'], adapterKey: string, amount: Money): Promise<Transfer> {
  await tx.query(
    `INSERT INTO rail_transfer (payment_id, kind, rail, adapter_key, idempotency_key, amount, currency) VALUES ($1,$2,'local_netting',$3,$4,$5,$6)
     ON CONFLICT (payment_id, kind) DO NOTHING`, [paymentId, kind, adapterKey, key(kind, paymentId), amount.amount.toString(), amount.currency]);
  return (await getTransfer(tx, paymentId, kind))!;
}

async function quoteOf(db: Db | pg.PoolClient, p: PaymentView): Promise<QuoteView> {
  const q = p.quoteId ? await loadQuote(db, p.quoteId) : null;
  if (!q) throw new Error(`payment ${p.id} has no quote`);
  return q;
}
const quoteExpired = (q: QuoteView, at: Date) => q.expiresAt.getTime() <= at.getTime();

// ---------------------------------------------------------------- the driver
/**
 * Performs the next system step for a payment, if there is one. Safe to call any number of times, concurrently
 * or after a crash: every step re-checks state under a row lock and every external call carries a deterministic
 * idempotency key. Humans act through submit / approve / compliance holds; everything else is driven from here.
 */
export async function advance(d: SettlementDeps, paymentId: string): Promise<AdvanceResult> {
  const p = await getPayment(d.db, paymentId);
  const t = now(d);
  const done = async (progressed: boolean, note?: string): Promise<AdvanceResult> =>
    ({ state: (await getPayment(d.db, paymentId)).state, progressed, ...(note ? { note } : {}) });

  switch (p.state) {
    case 'SUBMITTED':
      return done(await withTransaction(d.db, async (tx) => {
        if (!(await lockIn(tx, paymentId, 'SUBMITTED'))) return false;
        await sysTransition(tx, d, paymentId, 'SCREENING', 'submitted for screening'); return true;
      }));

    case 'SCREENING': return stepScreening(d, p, t);

    case 'QUOTED': case 'APPROVED': {
      const q = await quoteOf(d.db, p);
      if (quoteExpired(q, t)) return done(await expire(d, paymentId, p.state));
      if (p.state === 'QUOTED') return done(false, 'awaiting approval');
      await withTransaction(d.db, async (tx) => {
        if (!(await lockIn(tx, paymentId, 'APPROVED'))) return;
        await ensureTransfer(tx, paymentId, 'collection', await sourcePartner(tx, paymentId), money(BigInt(q.source.amount), q.source.currency));
        await sysTransition(tx, d, paymentId, 'AWAITING_FUNDS', 'collection instructed');
      });
      d.hook?.('after-collection-commit');
      await callCollection(d, paymentId);
      return done(true);
    }

    case 'AWAITING_FUNDS': {
      const q = await quoteOf(d.db, p);
      const tr = await getTransfer(d.db, paymentId, 'collection');
      if (tr && !tr.externalRef) { await callCollection(d, paymentId); return done(true, 'collection (re)instructed'); }
      if (tr?.externalRef && tr.state !== 'succeeded') {
        const st = await safeStatus(d, 'collection', tr);
        if (st.kind === 'succeeded') { await withTransaction(d.db, (tx) => onFundsReceived(tx, d, tr.adapterKey, tr.externalRef!, st.amount, t)); return done(true, 'funds found by poll'); }
      }
      if (quoteExpired(q, t) && (await getPayment(d.db, paymentId)).state === 'AWAITING_FUNDS') return done(await expire(d, paymentId, 'AWAITING_FUNDS'));
      return done(false, 'awaiting funds');
    }

    case 'FUNDED': return stepReserve(d, p, t);
    case 'RESERVED': return stepInstruct(d, p, t);

    case 'PAYOUT_INSTRUCTED': case 'PAYOUT_UNKNOWN': {
      const tr = await getTransfer(d.db, paymentId, 'payout');
      if (p.state === 'PAYOUT_INSTRUCTED' && tr && !tr.externalRef) { await callPayout(d, paymentId); return done(true, 'payout re-sent with the same key'); }
      return done(await resolvePayout(d, paymentId), 'resolved by querying the partner');
    }

    case 'PAYOUT_FAILED':
      return done(await withTransaction(d.db, async (tx) => {
        if (!(await lockIn(tx, paymentId, 'PAYOUT_FAILED'))) return false;
        await releaseActiveReservation(tx, paymentId, 'payout failed');
        await sysTransition(tx, d, paymentId, 'REFUND_PENDING', 'payout failed; returning funds'); return true;
      }));

    case 'REFUND_PENDING': return stepRefund(d, p);
    default: return done(false);
  }
}

/** Runs advance until nothing more happens (bounded), for tests and for the worker's catch-up. */
export async function advanceUntilStable(d: SettlementDeps, paymentId: string, max = 20): Promise<AdvanceResult> {
  let last = await advance(d, paymentId);
  for (let i = 0; i < max && last.progressed; i++) last = await advance(d, paymentId);
  return last;
}

async function sourcePartner(tx: pg.PoolClient, paymentId: string): Promise<string> {
  const r = await tx.query<{ source_partner: string }>('SELECT q.source_partner FROM payment p JOIN quote q ON q.id = p.quote_id WHERE p.id=$1', [paymentId]);
  return r.rows[0]!.source_partner;
}

async function expire(d: SettlementDeps, id: string, from: PaymentState): Promise<boolean> {
  return withTransaction(d.db, async (tx) => {
    if (!(await lockIn(tx, id, from))) return false;
    await sysTransition(tx, d, id, 'EXPIRED', 'quote expired'); return true;
  });
}

// ---------------------------------------------------------------- screening and quoting
async function stepScreening(d: SettlementDeps, p: PaymentView, t: Date): Promise<AdvanceResult> {
  const org = (await d.db.query<{ legal_name: string; country: string }>('SELECT legal_name, country FROM organisation WHERE id=$1', [p.organisationId])).rows[0]!;
  const ben = (await d.db.query<{ name: string; country: string }>('SELECT name, country FROM beneficiary WHERE id=$1', [p.beneficiaryId])).rows[0]!;
  // A clear result from the last few minutes is still true: asking again on every pass (while a quote waits for FX or liquidity) would only
  // write the same answer over and over. Anything that is not clear, or is older than the window, is asked afresh.
  const recent = async (type: 'organisation' | 'beneficiary', id: string): Promise<boolean> => (await d.db.query(
    `SELECT 1 FROM screening_result WHERE subject_type = $1 AND subject_id = $2 AND outcome = 'clear' AND provider <> 'ai_risk' AND created_at > $3::timestamptz - make_interval(secs => $4)
       AND NOT EXISTS (SELECT 1 FROM screening_result s2 WHERE s2.subject_type = $1 AND s2.subject_id = $2 AND s2.created_at > screening_result.created_at) LIMIT 1`, [type, id, t, d.rescreenAfterSeconds ?? 600])).rowCount === 1;
  const outcomes = [
    (await recent('organisation', p.organisationId)) ? 'clear' as const : await screenSubject(d.db, d.screening, { subjectType: 'organisation', subjectId: p.organisationId, name: org.legal_name, country: org.country.trim() }),
    (await recent('beneficiary', p.beneficiaryId!)) ? 'clear' as const : await screenSubject(d.db, d.screening, { subjectType: 'beneficiary', subjectId: p.beneficiaryId!, name: ben.name, country: ben.country.trim() }),
  ];
  const bad = outcomes.find((o) => o === 'hit' || o === 'review');
  if (bad) {
    await withTransaction(d.db, async (tx) => {
      if (!(await lockIn(tx, p.id, 'SCREENING'))) return;
      await sysTransition(tx, d, p.id, 'ON_HOLD', `screening ${bad}`);
      await raiseException(tx, `screening_${bad}`, p.id, { outcomes }, key('screen', p.id, bad));
    });
    return { state: 'ON_HOLD', progressed: true, note: `screening ${bad}` };
  }
  if (outcomes.includes('unknown')) return { state: 'SCREENING', progressed: false, note: 'screening provider gave no answer; not clear' };
  try {
    await quotePayment({ db: d.db, fx: d.fx, clock: () => t, ...(d.quoteTtlSeconds ? { quoteTtlSeconds: d.quoteTtlSeconds } : {}), ...(d.maxRateAgeSeconds ? { maxRateAgeSeconds: d.maxRateAgeSeconds } : {}) }, p.id);
    return { state: 'QUOTED', progressed: true };
  } catch (e) {
    if (e instanceof QuoteRefusedError) return { state: 'SCREENING', progressed: false, note: `quote refused: ${e.code}` };
    throw e;
  }
}

/** A customer asks again after expiry: a new quote, and (because QUOTED must be approved) a fresh approval. */
export async function requote(d: SettlementDeps, paymentId: string): Promise<QuoteView> {
  return quotePayment({ db: d.db, fx: d.fx, ...(d.clock ? { clock: d.clock } : {}) }, paymentId);
}

// ---------------------------------------------------------------- collection (funds in)
async function callCollection(d: SettlementDeps, paymentId: string): Promise<void> {
  const tr = await getTransfer(d.db, paymentId, 'collection');
  if (!tr || tr.externalRef) return;
  const org = (await d.db.query<{ legal_name: string; country: string; registration_number: string }>('SELECT o.legal_name, o.country, o.registration_number FROM organisation o JOIN payment p ON p.organisation_id=o.id WHERE p.id=$1', [paymentId])).rows[0]!;
  let res;
  try {
    res = await d.adapters.collection(tr.adapterKey).createCollection({ paymentId, amount: tr.amount, reference: paymentReference(paymentId),
      payer: { name: org.legal_name, country: org.country.trim(), registrationNumber: org.registration_number } }, tr.idempotencyKey);
  } catch (e) {
    await d.db.query('UPDATE rail_transfer SET attempts = attempts + 1, last_error = $2 WHERE id = $1', [tr.id, e instanceof Error ? e.message : 'error']);
    return; // unknown: retried with the same key
  }
  await withTransaction(d.db, async (tx) => {
    if (res.kind === 'accepted') {
      await tx.query("UPDATE rail_transfer SET external_ref=$2, state='submitted', attempts=attempts+1 WHERE id=$1", [tr.id, res.externalRef]);
    } else {
      await tx.query("UPDATE rail_transfer SET state='failed', attempts=attempts+1, last_error=$2 WHERE id=$1", [tr.id, res.reason]);
      await raiseException(tx, 'collection_rejected', paymentId, { reason: res.reason }, key('collrej', paymentId));
    }
  });
}

/**
 * Money has arrived at the source partner (webhook or poll). The ledger always records what actually arrived;
 * what the payment does next depends on amount and timing. Idempotent per transfer.
 */
async function onFundsReceived(tx: pg.PoolClient, d: SettlementDeps, adapterKey: string, externalRef: string, amount: Money, at: Date): Promise<void> {
  // Lock order: the payment first, then its transfer. Find the transfer without locking it, to learn which payment to lock.
  const found = (await tx.query<{ payment_id: string }>("SELECT payment_id FROM rail_transfer WHERE adapter_key=$1 AND external_ref=$2 AND kind='collection'", [adapterKey, externalRef])).rows[0];
  if (!found) throw new DeferredError('unknown collection reference');
  const paymentId = found.payment_id;
  const lock = await tx.query<{ state: PaymentState }>('SELECT state FROM payment WHERE id=$1 FOR UPDATE', [paymentId]);
  const tr = (await tx.query(`SELECT ${TCOLS}, payment_id FROM rail_transfer WHERE adapter_key=$1 AND external_ref=$2 AND kind='collection' FOR UPDATE`, [adapterKey, externalRef])).rows[0]!;
  if (tr.state === 'succeeded') return; // duplicate delivery
  const p = await getPayment(tx, paymentId);
  const q = await quoteOf(tx, p);
  const accts = await currencyAccounts(tx, amount.currency);
  const pool = await poolFor(tx, tr.adapter_key as string, amount.currency);
  if (!pool) throw new Error(`no pool for ${tr.adapter_key} ${amount.currency}`);
  await postJournal(tx, { idempotencyKey: key('receipt', tr.id as string), description: 'funds received at source partner', paymentId, entries: [
    { accountId: pool.ledgerAccountId, currency: amount.currency, amount: amount.amount }, { accountId: accts.customerFunds, currency: amount.currency, amount: -amount.amount }] });
  await tx.query("UPDATE rail_transfer SET state='succeeded', settled_amount=$2 WHERE id=$1", [tr.id, amount.amount.toString()]);
  await recordFundsReceived(tx, paymentId, amount.amount, at);
  const expected = money(BigInt(q.source.amount), q.source.currency);
  const state = lock.rows[0]!.state;
  const exact = amount.currency === expected.currency && amount.amount === expected.amount;
  const late = quoteExpired(q, at);

  if (state === 'AWAITING_FUNDS' && exact && !late) { await sysTransition(tx, d, paymentId, 'FUNDED', 'funding confirmed'); return; }
  if (state === 'AWAITING_FUNDS' && late) {
    await sysTransition(tx, d, paymentId, 'EXPIRED', 'quote expired before funds arrived');
    await sysTransition(tx, d, paymentId, 'REFUND_PENDING', 'late funds are refunded');
    await raiseException(tx, 'late_funds', paymentId, { received: amount.amount.toString() }, key('late', paymentId)); return;
  }
  if (state === 'AWAITING_FUNDS') { // right time, wrong amount (scenario 1)
    await sysTransition(tx, d, paymentId, 'ON_HOLD', 'amount mismatch');
    await raiseException(tx, 'amount_mismatch', paymentId, { expected: expected.amount.toString(), received: amount.amount.toString(), currency: amount.currency }, key('amt', paymentId)); return;
  }
  if (state === 'EXPIRED') {
    await sysTransition(tx, d, paymentId, 'REFUND_PENDING', 'late funds are refunded');
    await raiseException(tx, 'late_funds', paymentId, { received: amount.amount.toString() }, key('late', paymentId)); return;
  }
  await raiseException(tx, 'unexpected_funds', paymentId, { state, received: amount.amount.toString() }, key('unexp', paymentId, tr.id as string));
}

// ---------------------------------------------------------------- liquidity and payout
async function releaseActiveReservation(tx: pg.PoolClient, paymentId: string, reason: string): Promise<void> {
  const r = await tx.query<{ id: string }>("SELECT id FROM reservation WHERE payment_id=$1 AND state='active'", [paymentId]);
  for (const row of r.rows) await releaseReservation(tx, row.id, reason);
}

async function destPool(tx: pg.PoolClient, q: QuoteView) {
  const pool = await poolFor(tx, (await tx.query<{ dest_partner: string }>('SELECT dest_partner FROM quote WHERE id=$1', [q.id])).rows[0]!.dest_partner, q.destination.currency);
  if (!pool) throw new Error('destination pool missing');
  return pool;
}

/** R4: payout liquidity is reserved before anything is instructed. A short pool queues the payment (FIFO by funding time). */
async function stepReserve(d: SettlementDeps, p: PaymentView, t: Date): Promise<AdvanceResult> {
  const q = await quoteOf(d.db, p);
  try {
    await withTransaction(d.db, async (tx) => {
      if (!(await lockIn(tx, p.id, 'FUNDED'))) return;
      const pool = await destPool(tx, q);
      await reserve(tx, pool.id, p.id, BigInt(q.destination.amount), new Date(t.getTime() + (d.reservationTtlSeconds ?? 900) * 1000));
      await sysTransition(tx, d, p.id, 'RESERVED', 'liquidity reserved');
    });
    return { state: 'RESERVED', progressed: true };
  } catch (e) {
    if (e instanceof InsufficientLiquidityError) {
      await withTransaction(d.db, (tx) => raiseException(tx, 'liquidity_short', p.id, { available: e.available.toString(), needed: e.requested.toString() }, key('liq', p.id)));
      return { state: 'FUNDED', progressed: false, note: 'queued: destination liquidity is short' };
    }
    throw e;
  }
}

async function stepInstruct(d: SettlementDeps, p: PaymentView, t: Date): Promise<AdvanceResult> {
  const q = await quoteOf(d.db, p);
  try {
    await withTransaction(d.db, async (tx) => {
      if (!(await lockIn(tx, p.id, 'RESERVED'))) return;
      const live = await tx.query("SELECT 1 FROM reservation WHERE payment_id=$1 AND state='active'", [p.id]);
      if (!live.rowCount) { // the reservation lapsed while waiting: take it again before instructing
        await reserve(tx, (await destPool(tx, q)).id, p.id, BigInt(q.destination.amount), new Date(t.getTime() + (d.reservationTtlSeconds ?? 900) * 1000));
      }
      const dstPartner = (await tx.query<{ dest_partner: string }>('SELECT dest_partner FROM quote WHERE id=$1', [q.id])).rows[0]!.dest_partner;
      await ensureTransfer(tx, p.id, 'payout', dstPartner, money(BigInt(q.destination.amount), q.destination.currency));
      // The policy gate, R5 and R4 all run again inside this transition, immediately before the instruction.
      await applyTransition(tx, { paymentId: p.id, to: 'PAYOUT_INSTRUCTED', actor: SYS, idempotencyKey: key('sys', p.id, 'PAYOUT_INSTRUCTED'), reason: 'instructing payout', now: t });
    });
  } catch (e) {
    return blocked(d, p.id, e);
  }
  d.hook?.('after-instruct-commit');
  await callPayout(d, p.id);
  return { state: (await getPayment(d.db, p.id)).state, progressed: true };
}

/** A gate refused the instruction. Nothing was sent. Sanctions or verification failures go to compliance; policy changes to ops. */
async function blocked(d: SettlementDeps, id: string, e: unknown): Promise<AdvanceResult> {
  const msg = e instanceof Error ? e.message : String(e);
  if (e instanceof PolicyDeniedError) {
    await withTransaction(d.db, (tx) => raiseException(tx, 'policy_blocked', id, { reasons: e.decision.reasons, policyVersion: e.decision.policyVersion }, key('policy', id, e.decision.policyVersion)));
    return { state: 'RESERVED', progressed: false, note: 'blocked by policy' };
  }
  if (/R5/.test(msg)) {
    await withTransaction(d.db, async (tx) => {
      if (!(await lockIn(tx, id, 'RESERVED'))) return;
      await sysTransition(tx, d, id, 'ON_HOLD', 'verification or screening no longer clear');
      await raiseException(tx, 'verification_blocked', id, { message: msg }, key('r5', id));
    });
    return { state: 'ON_HOLD', progressed: true, note: 'held: screening no longer clear' };
  }
  throw e;
}

async function buildPayoutRequest(d: SettlementDeps, paymentId: string, tr: Transfer): Promise<PayoutRequest> {
  const r = (await d.db.query<{ legal_name: string; o_country: string; registration_number: string; name: string; b_country: string; payout_method: 'bank' | 'mobile_money'; account_details: Buffer; key_id: string; beneficiary_id: string }>(
    `SELECT o.legal_name, o.country AS o_country, o.registration_number, b.name, b.country AS b_country, b.payout_method, b.account_details, b.key_id, b.id AS beneficiary_id
       FROM payment p JOIN organisation o ON o.id=p.organisation_id JOIN beneficiary b ON b.id=p.beneficiary_id WHERE p.id=$1`, [paymentId])).rows[0]!;
  return { paymentId, amount: tr.amount, reference: paymentReference(paymentId),
    originator: { name: r.legal_name, country: r.o_country.trim(), registrationNumber: r.registration_number },
    beneficiary: { name: r.name, country: r.b_country.trim(), payoutMethod: r.payout_method, accountDetails: decryptJson(d.fieldKeys, r.key_id, r.account_details, `beneficiary:${r.beneficiary_id}`) } };
}

/**
 * Sends the instruction (outside any transaction). A timeout is "unknown", never "failed": the payment moves to
 * PAYOUT_UNKNOWN and is resolved by asking the partner, not by sending again blindly.
 */
async function callPayout(d: SettlementDeps, paymentId: string): Promise<void> {
  const tr = await getTransfer(d.db, paymentId, 'payout');
  if (!tr || tr.externalRef || tr.state === 'failed') return;
  const req = await buildPayoutRequest(d, paymentId, tr);
  let res;
  try { res = await d.adapters.payout(tr.adapterKey).instruct(req, tr.idempotencyKey); }
  catch (e) {
    await withTransaction(d.db, async (tx) => {
      const held = await lockIn(tx, paymentId, 'PAYOUT_INSTRUCTED');           // payment first, then its transfer
      await tx.query('UPDATE rail_transfer SET attempts = attempts + 1, last_error = $2 WHERE id = $1', [tr.id, e instanceof Error ? e.message : 'error']);
      if (held) await sysTransition(tx, d, paymentId, 'PAYOUT_UNKNOWN', 'no answer from partner');
    });
    await resolvePayout(d, paymentId);
    return;
  }
  if (res.kind === 'rejected') {
    await withTransaction(d.db, async (tx) => {
      const held = await lockIn(tx, paymentId, 'PAYOUT_INSTRUCTED');
      await tx.query("UPDATE rail_transfer SET state='failed', attempts=attempts+1, last_error=$2 WHERE id=$1", [tr.id, res.reason]);
      if (held) await sysTransition(tx, d, paymentId, 'PAYOUT_FAILED', 'partner rejected the payout');
    });
    return;
  }
  await d.db.query("UPDATE rail_transfer SET external_ref=$2, state='submitted', attempts=attempts+1 WHERE id=$1 AND external_ref IS NULL", [tr.id, res.externalRef]);
  await resolvePayout(d, paymentId);
}

async function safeStatus(d: SettlementDeps, kind: 'payout' | 'collection', tr: Transfer): Promise<AdapterStatus> {
  try {
    const a = kind === 'payout' ? d.adapters.payout(tr.adapterKey) : d.adapters.collection(tr.adapterKey);
    return await a.status({ idempotencyKey: tr.idempotencyKey, ...(tr.externalRef ? { externalRef: tr.externalRef } : {}) });
  } catch { return { kind: 'pending' }; } // can't tell: stay put
}

/** Resolves an instructed or unknown payout by asking the partner. Returns whether anything changed. */
async function resolvePayout(d: SettlementDeps, paymentId: string): Promise<boolean> {
  const tr = await getTransfer(d.db, paymentId, 'payout');
  if (!tr) return false;
  const st = await safeStatus(d, 'payout', tr);
  return withTransaction(d.db, (tx) => applyPayoutStatus(tx, d, paymentId, tr, st));
}

async function applyPayoutStatus(tx: pg.PoolClient, d: SettlementDeps, paymentId: string, tr: Transfer, st: AdapterStatus): Promise<boolean> {
  const p = await lockIn(tx, paymentId, 'PAYOUT_INSTRUCTED', 'PAYOUT_UNKNOWN');
  if (!p) return false;
  if (st.kind === 'pending') return false;
  if (st.kind === 'not_found') {
    await tx.query('UPDATE rail_transfer SET attempts = attempts + 1 WHERE id=$1', [tr.id]);
    if (p.state === 'PAYOUT_UNKNOWN') await raiseException(tx, 'payout_unknown', paymentId, { note: 'partner has no record under our key; needs a human decision' }, key('unk', paymentId));
    return false;
  }
  if (st.kind === 'failed') {
    await tx.query("UPDATE rail_transfer SET state='failed', last_error=$2 WHERE id=$1 AND state NOT IN ('succeeded','failed')", [tr.id, st.reason]);
    await sysTransition(tx, d, paymentId, 'PAYOUT_FAILED', 'partner reports failure'); return true;
  }
  // succeeded
  if (st.amount.currency !== tr.amount.currency || st.amount.amount !== tr.amount.amount) {
    await tx.query("UPDATE rail_transfer SET state='amount_mismatch', settled_amount=$2 WHERE id=$1 AND state NOT IN ('succeeded','failed')", [tr.id, st.amount.amount.toString()]);
    await raiseException(tx, 'payout_amount_mismatch', paymentId, { sent: tr.amount.amount.toString(), partnerPaid: st.amount.amount.toString() }, key('pam', paymentId));
    if (p.state === 'PAYOUT_INSTRUCTED') await sysTransition(tx, d, paymentId, 'PAYOUT_UNKNOWN', 'partner paid a different amount');
    return p.state === 'PAYOUT_INSTRUCTED';
  }
  await finalizePaid(tx, d, paymentId, tr, st.externalRef);
  return true;
}

/** Posts the settlement journal (two balanced sets joined by FX position accounts) and consumes the reservation atomically. */
async function finalizePaid(tx: pg.PoolClient, d: SettlementDeps, paymentId: string, tr: Transfer, externalRef: string): Promise<void> {
  const p = await getPayment(tx, paymentId); const q = await quoteOf(tx, p);
  const src = q.source.currency; const dst = q.destination.currency;
  const sa = await currencyAccounts(tx, src); const da = await currencyAccounts(tx, dst);
  const dPool = await destPool(tx, q);
  const A = BigInt(q.source.amount), F = BigInt(q.fee.amount), N = BigInt(q.net.amount), B = BigInt(q.destination.amount);
  const res = (await tx.query<{ id: string }>("SELECT id FROM reservation WHERE payment_id=$1 AND state='active'", [paymentId])).rows[0];
  if (!res) throw new Error('R4: no active reservation to pay out against');
  await consumeReservation(tx, res.id, { idempotencyKey: key('payout', paymentId), description: 'payout settled', paymentId, entries: [
    { accountId: sa.customerFunds, currency: src, amount: A }, { accountId: sa.feeIncome, currency: src, amount: -F }, { accountId: sa.fxPosition, currency: src, amount: -N },
    { accountId: dPool.ledgerAccountId, currency: dst, amount: -B }, { accountId: da.fxPosition, currency: dst, amount: B }] });
  await tx.query("UPDATE rail_transfer SET state='succeeded', settled_amount=$2, external_ref = COALESCE(external_ref, $3) WHERE id=$1", [tr.id, tr.amount.amount.toString(), externalRef]);
  await sysTransition(tx, d, paymentId, 'PAID', 'payout confirmed by partner');
}

// ---------------------------------------------------------------- refunds
async function stepRefund(d: SettlementDeps, p: PaymentView): Promise<AdvanceResult> {
  const coll = await getTransfer(d.db, p.id, 'collection');
  if (!coll || coll.state !== 'succeeded' || !coll.externalRef) return { state: p.state, progressed: false, note: 'no collected funds on record' };
  const received = money(BigInt(p.receivedAmount!), coll.amount.currency);
  const tr = await withTransaction(d.db, async (tx) => {
    await releaseActiveReservation(tx, p.id, 'refunding');
    await tx.query(`INSERT INTO rail_transfer (payment_id, kind, rail, adapter_key, idempotency_key, amount, currency) VALUES ($1,'refund','local_netting',$2,$3,$4,$5) ON CONFLICT (payment_id, kind) DO NOTHING`,
      [p.id, coll.adapterKey, key('refund', p.id), received.amount.toString(), received.currency]);
    return (await getTransfer(tx, p.id, 'refund'))!;
  });
  if (tr.state === 'succeeded') return { state: p.state, progressed: false };
  if (!tr.externalRef) {
    try {
      const res = await d.adapters.collection(tr.adapterKey).refund({ paymentId: p.id, amount: received, collectionRef: coll.externalRef, reference: `MN-RF-${p.id.slice(0, 8)}` }, tr.idempotencyKey);
      if (res.kind === 'accepted') await d.db.query("UPDATE rail_transfer SET external_ref=$2, state='submitted', attempts=attempts+1 WHERE id=$1 AND external_ref IS NULL", [tr.id, res.externalRef]);
      else await withTransaction(d.db, (tx) => raiseException(tx, 'refund_rejected', p.id, { reason: res.reason }, key('rfrej', p.id)));
    } catch { await d.db.query('UPDATE rail_transfer SET attempts = attempts + 1 WHERE id = $1', [tr.id]); return { state: p.state, progressed: false, note: 'refund outcome unknown; will retry with the same key' }; }
  }
  const fresh = (await getTransfer(d.db, p.id, 'refund'))!;
  const st = await safeStatus(d, 'payout', fresh);
  if (st.kind === 'succeeded') { await withTransaction(d.db, (tx) => finalizeRefund(tx, d, p.id, fresh)); return { state: 'REFUNDED', progressed: true }; }
  return { state: p.state, progressed: false, note: 'refund pending at partner' };
}

async function finalizeRefund(tx: pg.PoolClient, d: SettlementDeps, paymentId: string, tr: Transfer): Promise<void> {
  const p = await lockIn(tx, paymentId, 'REFUND_PENDING');
  if (!p) return;
  const coll = (await getTransfer(tx, paymentId, 'collection'))!;
  const amt = tr.amount;
  const accts = await currencyAccounts(tx, amt.currency);
  const pool = (await poolFor(tx, coll.adapterKey, amt.currency))!;
  await postJournal(tx, { idempotencyKey: key('refund', paymentId), description: 'funds returned to payer', paymentId, entries: [
    { accountId: accts.customerFunds, currency: amt.currency, amount: amt.amount }, { accountId: pool.ledgerAccountId, currency: amt.currency, amount: -amt.amount }] });
  await tx.query("UPDATE rail_transfer SET state='succeeded', settled_amount=$2 WHERE id=$1", [tr.id, amt.amount.toString()]);
  await sysTransition(tx, d, paymentId, 'REFUNDED', 'funds returned');
}

// ---------------------------------------------------------------- webhooks
class DeferredError extends Error {}
export interface WebhookOutcome { status: 'applied' | 'duplicate' | 'deferred' }

/**
 * Signed partner webhooks. Duplicates are recognised by event id and ignored (the same webhook five times acts once).
 * An event for something we have not recorded yet (out of order) is stored and applied once we catch up.
 */
export async function handleWebhook(d: SettlementDeps, adapterKey: string, headers: Record<string, string | undefined>, body: Uint8Array): Promise<WebhookOutcome> {
  const ev = d.adapters.payout(adapterKey).verifyWebhook(headers, body); // throws on a bad signature
  const stored = await d.db.query<{ processed_at: Date | null }>(
    `INSERT INTO webhook_event (adapter_key, event_id, payload) VALUES ($1,$2,$3)
     ON CONFLICT (adapter_key, event_id) DO UPDATE SET deliveries = webhook_event.deliveries + 1 RETURNING processed_at`,
    [adapterKey, ev.eventId, JSON.stringify(serialiseEvent(ev))]);
  if (stored.rows[0]!.processed_at) return { status: 'duplicate' };
  const r = await applyStoredEvent(d, adapterKey, ev);
  return { status: r === 'applied' ? 'applied' : r === 'duplicate' ? 'duplicate' : 'deferred' };
}

const serialiseEvent = (e: WebhookEvent) => ({ ...e, occurredAt: e.occurredAt.toISOString(), amount: e.amount ? { amount: e.amount.amount.toString(), currency: e.amount.currency } : null });
const parseEvent = (j: ReturnType<typeof serialiseEvent>): WebhookEvent => ({ eventId: j.eventId, type: j.type, externalRef: j.externalRef, occurredAt: new Date(j.occurredAt), sequence: j.sequence, ...(j.amount ? { amount: money(BigInt(j.amount.amount), j.amount.currency) } : {}) });

async function applyStoredEvent(d: SettlementDeps, adapterKey: string, ev: WebhookEvent): Promise<'applied' | 'duplicate' | 'deferred'> {
  try {
    return await withTransaction(d.db, async (tx): Promise<'applied' | 'duplicate'> => {
      const lockRow = await tx.query<{ processed_at: Date | null }>('SELECT processed_at FROM webhook_event WHERE adapter_key=$1 AND event_id=$2 FOR UPDATE', [adapterKey, ev.eventId]);
      // Concurrent deliveries of the same event queue up on this row lock; the ones that lose the race find it already done.
      if (lockRow.rows[0]?.processed_at) return 'duplicate';
      if (ev.type === 'collection.received') {
        if (!ev.amount) throw new Error('collection event without an amount');
        await onFundsReceived(tx, d, adapterKey, ev.externalRef, ev.amount, ev.occurredAt);
      } else {
        const kind = ev.type === 'refund.succeeded' ? 'refund' : 'payout';
        const row = (await tx.query(`SELECT ${TCOLS}, payment_id FROM rail_transfer WHERE adapter_key=$1 AND external_ref=$2 AND kind=$3`, [adapterKey, ev.externalRef, kind])).rows[0];   // not locked here: the payment lock (taken first, below) serialises everything about it
        if (!row) {
          // A netting residual transfer between partners is not a payment's transfer. Its webhook is only a hint that it
          // has moved: finality (and the amount the sender was debited) comes from asking the partner (resolveResidual).
          const residual = await tx.query("SELECT 1 FROM settlement_transfer WHERE debtor_adapter=$1 AND external_ref=$2", [adapterKey, ev.externalRef]);
          if (!residual.rowCount) throw new DeferredError('transfer not recorded yet');
          await tx.query('UPDATE webhook_event SET processed_at = now() WHERE adapter_key=$1 AND event_id=$2', [adapterKey, ev.eventId]);
          return 'applied';
        }
        const tr = toTransfer(row); const paymentId = row.payment_id as string;
        if (tr.state === 'succeeded' || tr.state === 'failed') {
          const agrees = (tr.state === 'succeeded') === (ev.type !== 'payout.failed');
          if (!agrees) await raiseException(tx, 'conflicting_event', paymentId, { event: ev.type, transferState: tr.state }, key('conf', paymentId, ev.eventId));
        } else if (ev.type === 'refund.succeeded') {
          await finalizeRefund(tx, d, paymentId, { ...tr, state: 'submitted' });
        } else {
          const st: AdapterStatus = ev.type === 'payout.failed' ? { kind: 'failed', reason: 'partner webhook' } : { kind: 'succeeded', amount: ev.amount!, externalRef: ev.externalRef };
          await applyPayoutStatus(tx, d, paymentId, tr, st);
        }
      }
      await tx.query('UPDATE webhook_event SET processed_at = now() WHERE adapter_key=$1 AND event_id=$2', [adapterKey, ev.eventId]);
      return 'applied';
    });
  } catch (e) {
    if (e instanceof DeferredError) return 'deferred';
    throw e;
  }
}

// ---------------------------------------------------------------- sweeps (the worker runs these on a timer)
export interface SweepResult { advanced: number; reservationsReleased: number; webhooksApplied: number }
const ACTIVE: PaymentState[] = ['SUBMITTED', 'SCREENING', 'QUOTED', 'APPROVED', 'AWAITING_FUNDS', 'FUNDED', 'RESERVED', 'PAYOUT_INSTRUCTED', 'PAYOUT_UNKNOWN', 'PAYOUT_FAILED', 'REFUND_PENDING'];

/** `only` limits a sweep to given payments (used by tests so they cannot disturb each other). */
export async function sweep(d: SettlementDeps, opts: { only?: readonly string[] } = {}): Promise<SweepResult> {
  const only = opts.only ?? null;
  // 0. Heal screening gaps: anyone left "unknown" by a provider outage is screened again (nothing passes while unknown).
  if (!only) {
    const unk = await d.db.query<{ id: string; name: string; country: string; t: 'organisation' | 'beneficiary' }>(
      `SELECT id, legal_name AS name, country, 'organisation' AS t FROM organisation WHERE screening_status = 'unknown'
       UNION ALL SELECT id, name, country, 'beneficiary' FROM beneficiary WHERE screening_status = 'unknown'`);
    for (const u of unk.rows) await screenSubject(d.db, d.screening, { subjectType: u.t, subjectId: u.id, name: u.name, country: u.country.trim() });
  }
  const t = now(d);
  // 1. Apply webhooks that arrived before we were ready for them.
  let webhooksApplied = 0;
  const pending = await d.db.query<{ adapter_key: string; payload: ReturnType<typeof serialiseEvent> }>('SELECT adapter_key, payload FROM webhook_event WHERE processed_at IS NULL ORDER BY received_at');
  for (const row of pending.rows) if ((await applyStoredEvent(d, row.adapter_key, parseEvent(row.payload))) === 'applied') webhooksApplied++;
  // 2. Release reservations that lapsed unused. Never one that backs a payout already in flight.
  const lapsed = await d.db.query<{ id: string }>(
    `SELECT r.id FROM reservation r JOIN payment p ON p.id = r.payment_id
      WHERE r.state='active' AND r.expires_at <= $1 AND p.state NOT IN ('PAYOUT_INSTRUCTED','PAYOUT_UNKNOWN','PAID','RECONCILED')
        AND ($2::uuid[] IS NULL OR p.id = ANY($2::uuid[]))`, [t, only]);
  for (const r of lapsed.rows) await withTransaction(d.db, (tx) => releaseReservation(tx, r.id, 'expired'));
  // 3. Drive every in-flight payment one step. Payments waiting for liquidity are served in the order they were funded.
  // Payments the outbox moved moments ago are left to it; the sweep is for what has been quiet.
  const due = await d.db.query<{ id: string }>('SELECT id FROM payment WHERE state = ANY($1) AND ($2::uuid[] IS NULL OR id = ANY($2::uuid[])) AND ($2::uuid[] IS NOT NULL OR updated_at < $3::timestamptz - interval \'3 seconds\') ORDER BY COALESCE(funded_at, created_at), id', [ACTIVE, only, t]);
  let advanced = 0;
  for (const row of due.rows) { const r = await advance(d, row.id).catch(() => null); if (r?.progressed) advanced++; }
  // 4. Move netting residuals along (plan, instruct, resolve). Never part of a customer payment's path.
  if (!only) await settleResiduals(d).catch(() => 0);
  return { advanced, reservationsReleased: lapsed.rowCount ?? 0, webhooksApplied };
}

// ---------------------------------------------------------------- human resolution of an unknown payout
/**
 * Operations may declare an unknown payout failed only with written evidence that the partner did not pay
 * (for example a partner statement). It is audited and leads to a refund. Declaring it paid needs the statement
 * match from M4, so it is not offered here.
 */
export async function opsDeclareUnknownPayoutFailed(d: SettlementDeps, p: Principal, paymentId: string, evidence: string): Promise<void> {
  requireRole(p, 'mnada_operations');
  if (evidence.trim().length < 10) throw Object.assign(new Error('written evidence is required'), { statusCode: 400 });
  // Declaring a payout failed sends the customer's money back. Do it only if the partner itself, asked again right now, says it did not pay:
  // a tired person with a wrong belief must not be able to refund money that has in fact been paid out.
  const tr = await getTransfer(d.db, paymentId, 'payout');
  if (!tr) throw Object.assign(new Error('this payment has no payout'), { statusCode: 409 });
  if (tr.state === 'amount_mismatch') throw Object.assign(new Error('the partner reported paying a different amount: money has moved. Do not declare this failed; settle it with the partner and compliance'), { statusCode: 409 });
  const st = await safeStatus(d, 'payout', tr);
  if (st.kind === 'succeeded') throw Object.assign(new Error('the partner now reports this payout as PAID: it cannot be declared failed'), { statusCode: 409 });
  if (st.kind === 'pending') throw Object.assign(new Error('the partner reports this payout as still in progress: wait for its result'), { statusCode: 409 });
  await withTransaction(d.db, async (tx) => {
    if (!(await lockIn(tx, paymentId, 'PAYOUT_UNKNOWN'))) throw Object.assign(new Error('payment is not in PAYOUT_UNKNOWN'), { statusCode: 409 });
    await tx.query("UPDATE rail_transfer SET state='failed', last_error=$2 WHERE id=$1 AND state NOT IN ('succeeded','failed')", [tr.id, 'declared failed by operations']);
    await applyTransition(tx, { paymentId, to: 'PAYOUT_FAILED', actor: { id: p.userId, role: 'mnada_operations' }, idempotencyKey: key('ops', paymentId, 'failed'), reason: evidence, now: now(d) });
    await appendAudit(tx, { actorId: p.userId, actorRole: 'mnada_operations', action: 'payout.declared_failed', entityType: 'payment', entityId: paymentId, payload: { evidence, partnerStatus: st.kind } });
  });
}

export { canTransition };
