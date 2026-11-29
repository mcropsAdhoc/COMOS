import type { AdapterStatus, PayoutRequest } from '@mnada/adapters';
import { chooseRail, computeNetting, type FlowItem } from '@mnada/netting';
import { evaluate } from '@mnada/policy';
import { type CurrencyCode, decimalsOf, money } from '@mnada/shared';
import type pg from 'pg';
import { currencyAccounts, poolFor } from './accounts.js';
import { appendAudit } from './audit.js';
import type { Principal } from './auth.js';
import { requireRole } from './authz.js';
import { type Db, withTransaction } from './db.js';
import { createAccount, postJournal, poolAvailableAmount } from './ledger.js';
import { currentPartnerAccount } from './partner-accounts.js';
import { loadSnapshot } from './policy-store.js';
import { parseRate } from './quotes.js';
import type { SettlementDeps } from './settlement.js';

const key = (...p: string[]) => p.join(':');

export interface BatchView {
  id: string; partnerA: string; partnerB: string; currencyA: CurrencyCode; currencyB: CurrencyCode;
  state: string; grossAtoB: bigint; grossBtoA: bigint; offset: bigint; residual: bigint; offsetBps: number;
  creditor: 'A' | 'B' | null; positionA: bigint; positionB: bigint; itemCount: number;
}
type BRow = { id: string; partner_a: string; partner_b: string; currency_a: string; currency_b: string; state: string; gross_a_to_b: string; gross_b_to_a: string; offset_amount: string; residual_amount: string; offset_bps: number; creditor: 'A' | 'B' | null; position_a: string; position_b: string; item_count: number };
const bview = (r: BRow): BatchView => ({ id: r.id, partnerA: r.partner_a, partnerB: r.partner_b, currencyA: r.currency_a.trim() as CurrencyCode, currencyB: r.currency_b.trim() as CurrencyCode,
  state: r.state, grossAtoB: BigInt(r.gross_a_to_b), grossBtoA: BigInt(r.gross_b_to_a), offset: BigInt(r.offset_amount), residual: BigInt(r.residual_amount), offsetBps: r.offset_bps,
  creditor: r.creditor, positionA: BigInt(r.position_a), positionB: BigInt(r.position_b), itemCount: r.item_count });
const BCOLS = 'id, partner_a, partner_b, currency_a, currency_b, state, gross_a_to_b, gross_b_to_a, offset_amount, residual_amount, offset_bps, creditor, position_a, position_b, item_count';

async function raise(tx: pg.PoolClient, kind: string, details: Record<string, unknown>, dedupe: string): Promise<void> {
  await tx.query('INSERT INTO ops_exception (kind, payment_id, details, dedupe_key) VALUES ($1,NULL,$2,$3) ON CONFLICT (dedupe_key) DO NOTHING', [kind, JSON.stringify(details), dedupe]);
}

interface Eligible { id: string; source_partner: string; dest_partner: string; net_amount: string; dest_amount: string; source_currency: string; dest_currency: string }
const ELIGIBLE = `SELECT p.id, q.source_partner, q.dest_partner, q.net_amount, q.dest_amount, q.source_currency, q.dest_currency
    FROM payment p JOIN quote q ON q.id = p.quote_id
   WHERE p.state IN ('PAID','RECONCILED') AND p.paid_at < $1 AND ($2::timestamptz IS NULL OR p.paid_at >= $2)
     AND NOT EXISTS (SELECT 1 FROM netting_item n WHERE n.payment_id = p.id)`;

// ---------------------------------------------------------------- the netting run
export interface NettingRunOptions { windowEnd?: Date; windowStart?: Date | null; actor?: { id: string } }

/**
 * Nets every PAID payment in the window that has not been netted yet, per partner pair. Netting happens AFTER payout:
 * it never delays a payment, it only decides what must cross the border afterwards. Each payment can be netted once, ever.
 */
export async function runNetting(d: SettlementDeps, opts: NettingRunOptions = {}): Promise<BatchView[]> {
  const end = opts.windowEnd ?? d.clock?.() ?? new Date();
  const actor = opts.actor?.id ?? 'system';
  const created: BatchView[] = [];
  const pairs = new Map<string, true>();
  for (const r of (await d.db.query<Eligible>(ELIGIBLE, [end, opts.windowStart ?? null])).rows) {
    pairs.set(r.source_partner < r.dest_partner ? `${r.source_partner}|${r.dest_partner}` : `${r.dest_partner}|${r.source_partner}`, true);
  }
  for (const pair of pairs.keys()) {
    const [a, b] = pair.split('|') as [string, string];
    const batch = await withTransaction(d.db, async (tx) => {
      // Lock the candidate payments so a concurrent run cannot net the same ones.
      const rows = (await tx.query<Eligible>(`${ELIGIBLE} AND ((q.source_partner = $3 AND q.dest_partner = $4) OR (q.source_partner = $4 AND q.dest_partner = $3)) ORDER BY p.paid_at, p.id FOR UPDATE OF p`, [end, opts.windowStart ?? null, a, b])).rows;
      if (rows.length === 0) return null;
      const ccy: { a?: string; b?: string } = {};
      const items: FlowItem[] = rows.map((r) => {
        const side = r.source_partner === a ? 'a_to_b' : 'b_to_a';
        const [ca, cb] = side === 'a_to_b' ? [r.source_currency, r.dest_currency] : [r.dest_currency, r.source_currency];
        if ((ccy.a && ccy.a !== ca) || (ccy.b && ccy.b !== cb)) throw new Error(`partner pair ${a}/${b} mixes currencies; one currency pair per partner pair`);
        ccy.a = ca; ccy.b = cb;
        return { id: r.id, side, sourceNet: BigInt(r.net_amount), destAmount: BigInt(r.dest_amount) };
      });
      const n = computeNetting(items);
      const ins = await tx.query<BRow>(
        `INSERT INTO netting_batch (partner_a, partner_b, currency_a, currency_b, window_start, window_end, gross_a_to_b, gross_b_to_a, offset_amount, residual_amount,
                                   offset_bps, creditor, position_a, position_b, item_count, created_by, state)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING ${BCOLS}`,
        [a, b, ccy.a!.trim(), ccy.b!.trim(), opts.windowStart ?? null, end, n.grossAtoB.toString(), n.grossBtoA.toString(), n.offset.toString(), n.residual.toString(),
         Number(n.offsetBps), n.creditor === null ? null : n.creditor, n.positionA.toString(), n.positionB.toString(), items.length, actor, n.consistent ? 'computed' : 'needs_attention']);
      const batch = bview(ins.rows[0]!);
      for (const it of items) {
        await tx.query('INSERT INTO netting_item (batch_id, payment_id, side, source_net, dest_amount) VALUES ($1,$2,$3,$4,$5)', [batch.id, it.id, it.side, it.sourceNet.toString(), it.destAmount.toString()]);
      }
      await appendAudit(tx, { actorId: actor, actorRole: null, action: 'netting.batch_created', entityType: 'netting_batch', entityId: batch.id,
        payload: { items: items.length, offset: batch.offset.toString(), residual: batch.residual.toString(), offsetBps: batch.offsetBps } });
      if (!n.consistent) {
        await raise(tx, 'netting_inconsistent', { batch: batch.id, positionA: batch.positionA.toString(), positionB: batch.positionB.toString() }, key('netinc', batch.id));
        return batch;
      }
      // Nothing needs to cross the border: close the positions (any leftover is a tracked FX difference) and finish.
      if (batch.creditor === null) {
        await closeBatch(tx, batch, null);
        await tx.query("UPDATE netting_batch SET state='settled', settled_at=now() WHERE id=$1", [batch.id]);
        return { ...batch, state: 'settled' };
      }
      return batch;
    });
    if (!batch) continue;
    created.push(batch);
    if (batch.state === 'computed') await planResidual(d, batch.id).catch(() => undefined); // best effort: the sweep retries
  }
  return created;
}

// ---------------------------------------------------------------- closing a batch in the ledger
interface TransferFacts { creditorSide: 'A' | 'B'; credited: bigint; debited: bigint }

/**
 * Closes the batch's FX positions. Without a transfer (everything offset) any leftover position goes to the FX difference
 * account. With a transfer: the creditor's pool rises by exactly what it was credited, the debtor's falls by what it was
 * actually debited, and the gap between that and the debtor's position is the FX difference.
 * Positive position = short (needs funds). Each currency's entries sum to zero.
 */
async function closeBatch(tx: pg.PoolClient, b: BatchView, t: TransferFacts | null): Promise<void> {
  const entries: Array<{ accountId: string; currency: CurrencyCode; amount: bigint }> = [];
  for (const side of ['A', 'B'] as const) {
    const ccy = side === 'A' ? b.currencyA : b.currencyB;
    const pos = side === 'A' ? b.positionA : b.positionB;
    const fx = (await currencyAccounts(tx, ccy)).fxPosition;
    const diff = await createAccount(tx, `fx_difference:${ccy}`, ccy, 'fx_position');
    const pool = (await poolFor(tx, side === 'A' ? b.partnerA : b.partnerB, ccy));
    const add = (accountId: string, amount: bigint) => { if (amount !== 0n) entries.push({ accountId, currency: ccy, amount }); };
    if (t === null) { add(fx, -pos); add(diff, pos); continue; }
    if (!pool) throw new Error(`no pool for ${side === 'A' ? b.partnerA : b.partnerB} ${ccy}`);
    if (side === t.creditorSide) { add(pool.ledgerAccountId, t.credited); add(fx, -pos); add(diff, pos - t.credited); }
    else { add(pool.ledgerAccountId, -t.debited); add(fx, -pos); add(diff, pos + t.debited); }
  }
  if (entries.length === 0) return;
  await postJournal(tx, { idempotencyKey: key('netting-close', b.id), description: 'netting batch closed', entries });
}

// ---------------------------------------------------------------- residual: plan, instruct, settle
const sideInfo = (b: BatchView, side: 'A' | 'B') => side === 'A' ? { adapter: b.partnerA, ccy: b.currencyA, pos: b.positionA } : { adapter: b.partnerB, ccy: b.currencyB, pos: b.positionB };

/** Debit needed (rounded up, debtor's currency) for the creditor to receive `credit` at a decimal-string rate of debtor->creditor major units. */
export function estimateDebit(credit: bigint, debtor: CurrencyCode, creditor: CurrencyCode, rate: string): bigint {
  const { num, den } = parseRate(rate);
  const n = num * 10n ** BigInt(decimalsOf(creditor));
  const dd = den * 10n ** BigInt(decimalsOf(debtor));
  return (credit * dd + n - 1n) / n;
}

async function partnerMeta(q: Db | pg.PoolClient, adapterKey: string): Promise<{ name: string; country: string; licence: string }> {
  const r = await q.query<{ name: string; country: string; licence_ref: string }>('SELECT name, country, licence_ref FROM partner WHERE adapter_key=$1 ORDER BY id LIMIT 1', [adapterKey]);
  if (!r.rows[0]) throw new Error(`unknown partner ${adapterKey}`);
  return { name: r.rows[0].name, country: r.rows[0].country.trim(), licence: r.rows[0].licence_ref };
}

/** Chooses the route (policy first, then cost), checks the creditor's confirmed account, estimates the debit, and records the transfer as pending. */
export async function planResidual(d: SettlementDeps, batchId: string): Promise<'planned' | 'blocked' | 'exists'> {
  const bRow = (await d.db.query<BRow>(`SELECT ${BCOLS} FROM netting_batch WHERE id=$1`, [batchId])).rows[0];
  if (!bRow) throw new Error('batch not found');
  const b = bview(bRow);
  if (b.state !== 'computed' || b.creditor === null) return 'exists';
  const cred = sideInfo(b, b.creditor); const deb = sideInfo(b, b.creditor === 'A' ? 'B' : 'A');
  const credited = cred.pos; const debtorPos = -deb.pos;
  const block = async (kind: string, details: Record<string, unknown>) => {
    await withTransaction(d.db, async (tx) => {
      await raise(tx, kind, { batch: batchId, ...details }, key(kind, batchId));
      await tx.query("UPDATE netting_batch SET state='needs_attention' WHERE id=$1 AND state='computed'", [batchId]);
    });
    return 'blocked' as const;
  };
  if (credited <= 0n || debtorPos <= 0n) return block('residual_unexplained', { creditorPosition: credited.toString(), debtorPosition: debtorPos.toString() });

  const debMeta = await partnerMeta(d.db, deb.adapter); const credMeta = await partnerMeta(d.db, cred.adapter);
  const t = d.clock?.() ?? new Date();
  const snapshot = await loadSnapshot(d.db);
  const costs = (await d.db.query<{ rail: string; bps: number; fixed: string }>('SELECT rail, bps, fixed FROM rail_cost')).rows.map((r) => ({ rail: r.rail, bps: r.bps, fixed: BigInt(r.fixed) }));
  const allowed = new Set<string>(); const reasons: Record<string, string[]> = {};
  for (const c of costs) {
    const dec = evaluate({ sourceCountry: debMeta.country, destinationCountry: credMeta.country, rail: c.rail as 'bank', amount: money(debtorPos, deb.ccy), organisationRiskTier: 'n/a', at: t, purpose: 'rebalancing' }, snapshot);
    if (dec.allowed) allowed.add(c.rail); else reasons[c.rail] = dec.reasons;
  }
  const supported = new Set<string>(d.adapters.payout(deb.adapter).capabilities().rails);
  const route = chooseRail(credited, costs, allowed, supported);
  if (!route) return block('no_residual_route', { reasons });
  const account = await currentPartnerAccount(d.db, d.fieldKeys, cred.adapter, cred.ccy);
  if (!account) return block('partner_account_missing', { partner: cred.adapter, currency: cred.ccy });

  let rate;
  try { rate = await d.fx.getRate({ from: deb.ccy, to: cred.ccy }); } catch { return 'blocked'; } // FX down: stay computed, the sweep retries
  const estimate = estimateDebit(credited, deb.ccy, cred.ccy, rate.rate);
  await withTransaction(d.db, async (tx) => {
    const ins = await tx.query(
      `INSERT INTO settlement_transfer (batch_id, rail, debtor_adapter, creditor_adapter, debtor_currency, creditor_currency, amount, debtor_position, estimated_debit, fx_tolerance_bps, policy_version, idempotency_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (batch_id) DO NOTHING`,
      [batchId, route.rail, deb.adapter, cred.adapter, deb.ccy, cred.ccy, credited.toString(), debtorPos.toString(), estimate.toString(), d.fxToleranceBps ?? 100, 'policy-snapshot', key('residual', batchId)]);
    if (ins.rowCount) {
      await tx.query("UPDATE netting_batch SET state='residual_pending' WHERE id=$1 AND state='computed'", [batchId]);
      await appendAudit(tx, { actorId: 'system', actorRole: null, action: 'netting.residual_planned', entityType: 'netting_batch', entityId: batchId,
        payload: { rail: route.rail, cost: route.cost.toString(), credited: credited.toString(), estimatedDebit: estimate.toString() } });
    }
  });
  return 'planned';
}

interface ST { id: string; batch_id: string; rail: string; debtor_adapter: string; creditor_adapter: string; debtor_currency: string; creditor_currency: string; amount: string; debtor_position: string; estimated_debit: string; fx_tolerance_bps: number; idempotency_key: string; external_ref: string | null; state: string; attempts: number }
const getST = async (q: Db | pg.PoolClient, batchId: string) => (await q.query<ST>('SELECT * FROM settlement_transfer WHERE batch_id=$1', [batchId])).rows[0] ?? null;

/**
 * Instructs the residual transfer. Immediately before sending it re-checks (1) the FX estimate against what netting saw,
 * (2) that the debtor can fund it, and (3) policy, again (R2). A sharp currency move parks the transfer for a human.
 */
export async function instructResidual(d: SettlementDeps, batchId: string): Promise<'instructed' | 'review' | 'blocked' | 'noop'> {
  const st = await getST(d.db, batchId);
  if (!st || st.state !== 'pending' || st.external_ref) return 'noop';
  const t = d.clock?.() ?? new Date();
  const debCcy = st.debtor_currency.trim() as CurrencyCode; const crCcy = st.creditor_currency.trim() as CurrencyCode;
  const credited = BigInt(st.amount); const est1 = BigInt(st.estimated_debit);
  const except = async (kind: string, details: Record<string, unknown>, state?: string) => withTransaction(d.db, async (tx) => {
    await raise(tx, kind, { batch: batchId, ...details }, key(kind, batchId, String(details.estimate2 ?? '')));
    if (state) { await tx.query('UPDATE settlement_transfer SET state=$2 WHERE id=$1', [st.id, state]); await tx.query("UPDATE netting_batch SET state='residual_review' WHERE id=$1", [batchId]); }
  });

  // (1) currency move since netting
  let rate;
  try { rate = await d.fx.getRate({ from: debCcy, to: crCcy }); } catch { return 'blocked'; }
  const est2 = estimateDebit(credited, debCcy, crCcy, rate.rate);
  const moveBps = ((est2 > est1 ? est2 - est1 : est1 - est2) * 10_000n) / est1;
  if (moveBps > BigInt(st.fx_tolerance_bps)) {
    await except('fx_moved', { estimate1: est1.toString(), estimate2: est2.toString(), moveBps: moveBps.toString(), toleranceBps: st.fx_tolerance_bps }, 'review');
    return 'review';
  }
  // (2) the debtor can fund it without eating into liquidity reserved for payouts
  const debPool = await poolFor(d.db, st.debtor_adapter, debCcy);
  if (!debPool || (await poolAvailableAmount(d.db, debPool.id)) < est2) { await except('residual_liquidity_short', { estimate2: est2.toString() }); return 'blocked'; }
  // (3) policy again, on a fresh snapshot, immediately before the instruction
  const debMeta = await partnerMeta(d.db, st.debtor_adapter); const crMeta = await partnerMeta(d.db, st.creditor_adapter);
  const dec = evaluate({ sourceCountry: debMeta.country, destinationCountry: crMeta.country, rail: st.rail as 'bank', amount: money(BigInt(st.debtor_position), debCcy), organisationRiskTier: 'n/a', at: t, purpose: 'rebalancing' }, await loadSnapshot(d.db));
  if (!dec.allowed) { await except('policy_blocked', { reasons: dec.reasons, policyVersion: dec.policyVersion, estimate2: est2.toString() }); return 'blocked'; }
  const account = await currentPartnerAccount(d.db, d.fieldKeys, st.creditor_adapter, crCcy);
  if (!account) { await except('partner_account_missing', { partner: st.creditor_adapter }); return 'blocked'; }

  const req: PayoutRequest = {
    paymentId: batchId, amount: money(credited, crCcy), debitCurrency: debCcy, purpose: 'netting_residual', reference: `MN-NET-${batchId.slice(0, 8)}`,
    originator: { name: debMeta.name, country: debMeta.country, registrationNumber: debMeta.licence },
    beneficiary: { name: crMeta.name, country: crMeta.country, payoutMethod: 'bank', accountDetails: { ...account, adapter_key: st.creditor_adapter } },
  };
  let res;
  try { res = await d.adapters.payout(st.debtor_adapter).instruct(req, st.idempotency_key); }
  catch (e) { await d.db.query('UPDATE settlement_transfer SET attempts = attempts + 1, last_error = $2 WHERE id = $1', [st.id, e instanceof Error ? e.message : 'error']); return 'instructed'; } // unknown: resolved by status, never re-sent blindly
  await withTransaction(d.db, async (tx) => {
    if (res.kind === 'accepted') {
      await tx.query("UPDATE settlement_transfer SET external_ref=$2, state='submitted', attempts=attempts+1 WHERE id=$1", [st.id, res.externalRef]);
      await tx.query("UPDATE netting_batch SET state='residual_instructed' WHERE id=$1", [batchId]);
    } else {
      await tx.query("UPDATE settlement_transfer SET state='failed', attempts=attempts+1, last_error=$2 WHERE id=$1", [st.id, res.reason]);
      await tx.query("UPDATE netting_batch SET state='needs_attention' WHERE id=$1", [batchId]);
      await raise(tx, 'residual_rejected', { batch: batchId, reason: res.reason }, key('resrej', batchId));
    }
  });
  return 'instructed';
}

/** Polls the debtor partner for the transfer's outcome and, on confirmed success, posts the closing journal. */
export async function resolveResidual(d: SettlementDeps, batchId: string): Promise<boolean> {
  const st = await getST(d.db, batchId);
  if (!st || st.state === 'succeeded' || st.state === 'failed' || st.state === 'pending' && st.attempts === 0 && !st.external_ref) return false;
  let status;
  try { status = await d.adapters.payout(st.debtor_adapter).status({ idempotencyKey: st.idempotency_key, ...(st.external_ref ? { externalRef: st.external_ref } : {}) }); }
  catch { return false; }
  if (status.kind === 'pending') return false;
  try { return await settleFromStatus(d, batchId, status); }
  catch (e) {
    await withTransaction(d.db, (tx) => raise(tx, 'residual_posting_failed', { batch: batchId, error: e instanceof Error ? e.message : String(e) }, key('respostf', batchId)));
    return false;
  }
}

async function settleFromStatus(d: SettlementDeps, batchId: string, status: AdapterStatus): Promise<boolean> {
  if (status.kind === 'pending') return false;
  return withTransaction(d.db, async (tx) => {
    const cur = await getST(tx, batchId);
    if (!cur || cur.state === 'succeeded' || cur.state === 'failed') return false;
    if (status.kind === 'not_found') { await raise(tx, 'residual_unknown', { batch: batchId, note: 'partner has no record under our key; needs a human decision' }, key('resunk', batchId)); return false; }
    if (status.kind === 'failed') {
      await tx.query("UPDATE settlement_transfer SET state='failed', last_error=$2 WHERE id=$1", [cur.id, status.reason]);
      await tx.query("UPDATE netting_batch SET state='needs_attention' WHERE id=$1", [batchId]);
      await raise(tx, 'residual_failed', { batch: batchId, reason: status.reason }, key('resfail', batchId));
      return true;
    }
    const credited = BigInt(cur.amount);
    if (status.amount.amount !== credited || status.amount.currency !== cur.creditor_currency.trim() || !status.debited || status.debited.currency !== cur.debtor_currency.trim()) {
      await tx.query("UPDATE settlement_transfer SET state='amount_mismatch', settled_amount=$2 WHERE id=$1 AND state NOT IN ('succeeded','failed')", [cur.id, status.amount.amount.toString()]);
      await tx.query("UPDATE netting_batch SET state='needs_attention' WHERE id=$1", [batchId]);
      await raise(tx, 'residual_amount_mismatch', { batch: batchId, expected: credited.toString(), partnerReports: status.amount.amount.toString(), debited: status.debited?.amount.toString() ?? null }, key('resmis', batchId));
      return true;
    }
    const b = bview((await tx.query<BRow>(`SELECT ${BCOLS} FROM netting_batch WHERE id=$1 FOR UPDATE`, [batchId])).rows[0]!);
    // The money has already moved at the partner. Make sure the ledger can record it before we try; if it cannot, keep the fact
    // for a human instead of losing it (the pool floor itself is checked again at commit).
    const debPool = await poolFor(tx, cur.debtor_adapter, cur.debtor_currency.trim() as CurrencyCode);
    if (!debPool || (await poolAvailableAmount(tx, debPool.id)) < status.debited.amount) {
      await raise(tx, 'residual_posting_blocked', { batch: batchId, debited: status.debited.amount.toString(), note: 'transfer succeeded at the partner but the debtor pool cannot absorb the debit in the ledger' }, key('respostb', batchId));
      return false;
    }
    await closeBatch(tx, b, { creditorSide: b.creditor!, credited, debited: status.debited.amount });
    await tx.query("UPDATE settlement_transfer SET state='succeeded', settled_amount=$2, debited_amount=$3 WHERE id=$1", [cur.id, credited.toString(), status.debited.amount.toString()]);
    await tx.query("UPDATE netting_batch SET state='settled', settled_at=now() WHERE id=$1", [batchId]);
    await appendAudit(tx, { actorId: 'system', actorRole: null, action: 'netting.batch_settled', entityType: 'netting_batch', entityId: batchId,
      payload: { credited: credited.toString(), debited: status.debited.amount.toString(), estimatedDebit: cur.estimated_debit } });
    return true;
  });
}

/** After a sharp currency move, operations accept the new estimate (on the record) and the transfer goes ahead. */
export async function approveResidualAfterFxMove(d: SettlementDeps, p: Principal, batchId: string, reason: string): Promise<void> {
  requireRole(p, 'mnada_operations');
  if (reason.trim().length < 10) throw Object.assign(new Error('a written reason is required'), { statusCode: 400 });
  const st = await getST(d.db, batchId);
  if (!st || st.state !== 'review') throw Object.assign(new Error('this batch is not waiting for review'), { statusCode: 409 });
  const debCcy = st.debtor_currency.trim() as CurrencyCode; const crCcy = st.creditor_currency.trim() as CurrencyCode;
  const rate = await d.fx.getRate({ from: debCcy, to: crCcy });
  const est2 = estimateDebit(BigInt(st.amount), debCcy, crCcy, rate.rate);
  await withTransaction(d.db, async (tx) => {
    await tx.query("UPDATE settlement_transfer SET estimated_debit=$2, state='pending' WHERE id=$1 AND state='review'", [st.id, est2.toString()]);
    await tx.query("UPDATE netting_batch SET state='residual_pending' WHERE id=$1", [batchId]);
    await appendAudit(tx, { actorId: p.userId, actorRole: 'mnada_operations', action: 'netting.fx_move_accepted', entityType: 'netting_batch', entityId: batchId, payload: { reason, previousEstimate: st.estimated_debit, newEstimate: est2.toString() } });
  }, { kind: 'staff' });
}

/** Drives every open batch one step: plan what is only computed, instruct what is pending, resolve what is in flight. */
export async function settleResiduals(d: SettlementDeps): Promise<number> {
  let n = 0;
  const open = await d.db.query<{ id: string; state: string }>("SELECT id, state FROM netting_batch WHERE state IN ('computed','residual_pending','residual_instructed') ORDER BY created_at");
  for (const b of open.rows) {
    if (b.state === 'computed' && (await planResidual(d, b.id).catch(() => 'blocked')) === 'planned') n++;
    const s = await getST(d.db, b.id);
    if (s?.state === 'pending' && !s.external_ref && s.attempts === 0) { if ((await instructResidual(d, b.id).catch(() => 'blocked')) === 'instructed') n++; }
    if (await resolveResidual(d, b.id).catch(() => false)) n++;
  }
  return n;
}

export async function getBatch(db: Db, id: string): Promise<BatchView | null> {
  const r = await db.query<BRow>(`SELECT ${BCOLS} FROM netting_batch WHERE id=$1`, [id]);
  return r.rows[0] ? bview(r.rows[0]) : null;
}
