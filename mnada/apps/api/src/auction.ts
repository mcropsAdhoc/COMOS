import { createHash } from 'node:crypto';
import { evaluate } from '@mnada/policy';
import { type CurrencyCode, money } from '@mnada/shared';
import { appendAudit } from './audit.js';
import type { Principal } from './auth.js';
import { requireRole } from './authz.js';
import { decryptJson, encryptJson } from './crypto.js';
import { type Db, withTransaction } from './db.js';
import { loadSnapshot } from './policy-store.js';
import type { SettlementDeps } from './settlement.js';

const key = (...p: string[]) => p.join(':');
const fail = (message: string, statusCode: number) => Object.assign(new Error(message), { statusCode });

export interface LpApprovalInput { adapterKey: string; debtorCurrency: CurrencyCode; creditorCurrency: CurrencyCode; reference: string; evidenceFile: string; validFrom: Date; validTo: Date }

/** Step one of two-person control for a liquidity provider. It grants nothing until a different administrator confirms. */
export async function enterProviderApproval(db: Db, p: Principal, a: LpApprovalInput): Promise<string> {
  requireRole(p, 'administrator');
  return withTransaction(db, async (tx) => {
    const partner = await tx.query("SELECT 1 FROM partner WHERE adapter_key=$1 AND type='liquidity_provider'", [a.adapterKey]);
    if (!partner.rowCount) throw fail(`${a.adapterKey} is not a registered liquidity provider`, 400);
    const r = await tx.query<{ id: string }>(
      'INSERT INTO liquidity_provider_approval (adapter_key, debtor_currency, creditor_currency, reference, evidence_file, valid_from, valid_to, entered_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
      [a.adapterKey, a.debtorCurrency, a.creditorCurrency, a.reference, a.evidenceFile, a.validFrom, a.validTo, p.userId]);
    await appendAudit(tx, { actorId: p.userId, actorRole: 'administrator', action: 'lp_approval.entered', entityType: 'liquidity_provider_approval', entityId: r.rows[0]!.id, payload: { adapterKey: a.adapterKey, pair: `${a.debtorCurrency}>${a.creditorCurrency}` } });
    return r.rows[0]!.id;
  }, { kind: 'staff' });
}
export async function confirmProviderApproval(db: Db, p: Principal, id: string): Promise<void> {
  requireRole(p, 'administrator');
  await withTransaction(db, async (tx) => {
    const r = await tx.query('UPDATE liquidity_provider_approval SET confirmed_by=$2, confirmed_at=now() WHERE id=$1', [id, p.userId]);
    if (!r.rowCount) throw fail('approval not found', 404);
    await appendAudit(tx, { actorId: p.userId, actorRole: 'administrator', action: 'lp_approval.confirmed', entityType: 'liquidity_provider_approval', entityId: id });
  }, { kind: 'staff' });
}
/** Takes effect at once: a revoked provider's bid is excluded at award, and it is refused again right before it is instructed. */
export async function revokeProviderApproval(db: Db, p: Principal, id: string, reason: string): Promise<void> {
  requireRole(p, 'administrator', 'compliance_officer');
  await withTransaction(db, async (tx) => {
    const r = await tx.query('UPDATE liquidity_provider_approval SET revoked_by=$2, revoked_at=now() WHERE id=$1', [id, p.userId]);
    if (!r.rowCount) throw fail('approval not found', 404);
    await appendAudit(tx, { actorId: p.userId, actorRole: 'administrator', action: 'lp_approval.revoked', entityType: 'liquidity_provider_approval', entityId: id, payload: { reason } });
  }, { kind: 'staff' });
}

export interface AuctionView {
  id: string; batchId: string; state: string; amount: string; creditorCurrency: string; debtorCurrency: string; reserveDebit: string; deadline: string;
  /** Amounts stay hidden until the deadline has passed and the bids are opened. */
  bids: Array<{ provider: string; status: string; debit: string | null; reason: string | null }>;
  winner: { provider: string; debit: string } | null;
}
export async function getAuction(db: Db, id: string): Promise<AuctionView | null> {
  const a = (await db.query<Record<string, string | Date | null>>('SELECT * FROM auction WHERE id=$1', [id])).rows[0];
  if (!a) return null;
  const bids = (await db.query<{ provider_adapter: string; status: string; debit_amount: string | null; reason: string | null }>('SELECT provider_adapter, status, debit_amount, reason FROM auction_bid WHERE auction_id=$1 ORDER BY provider_adapter', [id])).rows;
  return {
    id, batchId: a.batch_id as string, state: a.state as string, amount: String(a.amount), creditorCurrency: String(a.creditor_currency).trim(), debtorCurrency: String(a.debtor_currency).trim(),
    reserveDebit: String(a.reserve_debit), deadline: (a.deadline as Date).toISOString(),
    bids: bids.map((b) => ({ provider: b.provider_adapter, status: b.status, debit: b.debit_amount, reason: b.reason })),
    winner: a.winner_adapter ? { provider: a.winner_adapter as string, debit: String(a.winning_debit) } : null,
  };
}

interface TransferRow { id: string; state: string; external_ref: string | null; attempts: number; amount: string; estimated_debit: string; debtor_adapter: string; creditor_adapter: string; debtor_currency: string; creditor_currency: string; debtor_position: string; rail: string }

/**
 * Opens the auction for a residual that has been planned but not yet sent. Every approved provider is asked for ONE bid, privately and
 * concurrently; each answer is stored encrypted, so nobody (including staff) can read a price before the deadline. Nothing is sent while it is open.
 */
export async function openAuction(d: SettlementDeps, p: Principal, batchId: string): Promise<AuctionView> {
  requireRole(p, 'mnada_operations');
  const t = d.clock?.() ?? new Date();
  const st = (await d.db.query<TransferRow>('SELECT * FROM settlement_transfer WHERE batch_id=$1', [batchId])).rows[0];
  if (!st) throw fail('this batch has no residual transfer to auction', 404);
  if (st.state !== 'pending' || st.external_ref || st.attempts !== 0) throw fail('only a residual that has not been sent can be auctioned', 409);
  const debCcy = st.debtor_currency.trim() as CurrencyCode; const crCcy = st.creditor_currency.trim() as CurrencyCode;
  // policy first (R3): the residual must be allowed to move between these countries at all
  const meta = async (k: string) => (await d.db.query<{ country: string }>('SELECT country FROM partner WHERE adapter_key=$1 ORDER BY id LIMIT 1', [k])).rows[0]!.country.trim();
  const dec = evaluate({ sourceCountry: await meta(st.debtor_adapter), destinationCountry: await meta(st.creditor_adapter), rail: 'bank', amount: money(BigInt(st.debtor_position), debCcy), organisationRiskTier: 'n/a', at: t, purpose: 'rebalancing' }, await loadSnapshot(d.db));
  if (!dec.allowed) throw fail(`policy does not allow this transfer: ${dec.reasons.join('; ')}`, 409);
  if ((await d.db.query('SELECT 1 FROM auction WHERE batch_id=$1', [batchId])).rowCount) throw fail('this residual has already been auctioned: there is one auction per residual', 409);
  const providers = (await d.db.query<{ adapter_key: string }>(
    "SELECT DISTINCT a.adapter_key FROM liquidity_provider_approval a WHERE lp_approved(a.adapter_key, $1, $2, now()) AND a.adapter_key NOT IN ($3,$4) ORDER BY 1", [debCcy, crCcy, st.debtor_adapter, st.creditor_adapter])).rows.map((r) => r.adapter_key);
  if (!providers.length) throw fail('no approved liquidity provider for this currency pair', 409);

  const credited = BigInt(st.amount);
  const reserve = (BigInt(st.estimated_debit) * BigInt(10_000 + (d.auctionReserveBps ?? 100)) + 9_999n) / 10_000n;
  const seconds = d.auctionSeconds ?? 300;
  let auctionId: string;
  try {
    auctionId = await withTransaction(d.db, async (tx) => {
      const r = await tx.query<{ id: string }>(
        `INSERT INTO auction (batch_id, transfer_id, debtor_adapter, creditor_adapter, debtor_currency, creditor_currency, amount, reserve_debit, opens_at, deadline, opened_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now(), now() + make_interval(secs => $9), $10) RETURNING id`,
        [batchId, st.id, st.debtor_adapter, st.creditor_adapter, debCcy, crCcy, credited.toString(), reserve.toString(), seconds, p.userId]);
      await appendAudit(tx, { actorId: p.userId, actorRole: 'mnada_operations', action: 'auction.opened', entityType: 'netting_batch', entityId: batchId, payload: { auctionId: r.rows[0]!.id, providers, amount: credited.toString(), reserve: reserve.toString() } });
      return r.rows[0]!.id;
    }, { kind: 'staff' });
  } catch (e) {
    if (e instanceof Error && /auction/.test(e.message) && (e as { code?: string }).code === '23514') throw fail(e.message, 403);
    throw e;
  }
  const deadline = new Date((await d.db.query<{ deadline: Date }>('SELECT deadline FROM auction WHERE id=$1', [auctionId])).rows[0]!.deadline);
  // ask every provider, each on its own, with a time limit: one slow provider cannot hold up the rest
  const timeout = d.auctionBidTimeoutMs ?? 5_000;
  const asks = await Promise.all(providers.map(async (k) => {
    try {
      const res = await Promise.race([
        d.adapters.liquidity(k).requestBid({ auctionId, amount: money(credited, crCcy), debitCurrency: debCcy, deadline }),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('bid timed out')), timeout).unref()),
      ]);
      return { k, res } as const;
    } catch (e) { return { k, err: e instanceof Error ? e.message : 'error' } as const; }
  }));
  await withTransaction(d.db, async (tx) => {
    for (const a of asks) {
      if ('err' in a) { await tx.query("INSERT INTO auction_bid (auction_id, provider_adapter, status, reason) VALUES ($1,$2,'error',$3)", [auctionId, a.k, a.err]); continue; }
      if (a.res.kind === 'no_bid') { await tx.query("INSERT INTO auction_bid (auction_id, provider_adapter, status, reason) VALUES ($1,$2,'declined',$3)", [auctionId, a.k, a.res.reason]); continue; }
      const sealed = encryptJson(d.fieldKeys, { debit: a.res.debit.amount.toString(), currency: a.res.debit.currency, validUntil: a.res.validUntil.toISOString(), providerRef: a.res.providerRef }, key('auction', auctionId, a.k));
      await tx.query("INSERT INTO auction_bid (auction_id, provider_adapter, sealed, key_id, commitment, status) VALUES ($1,$2,$3,$4,$5,'sealed')",
        [auctionId, a.k, sealed, d.fieldKeys.keyId, createHash('sha256').update(sealed).digest('hex')]);
    }
  }, { kind: 'staff' });
  return (await getAuction(d.db, auctionId))!;
}

/**
 * After the deadline: open every sealed bid, exclude any that is not valid (wrong currency, dearer than the reserve, expired, provider no longer
 * approved or licensed), award the lowest, and hand the transfer to the winner at exactly the bid price. With no valid bid the residual goes by
 * its planned route as if there had been no auction. The database re-checks that the winner is the lowest valid bid.
 */
export async function closeAuction(d: SettlementDeps, auctionId: string): Promise<'awarded' | 'no_award' | 'not_due' | 'already_closed'> {
  return withTransaction(d.db, async (tx) => {
    const a = (await tx.query<{ id: string; batch_id: string; transfer_id: string; state: string; reserve_debit: string; debtor_currency: string; creditor_currency: string; due: boolean }>(
      'SELECT id, batch_id, transfer_id, state, reserve_debit, debtor_currency, creditor_currency, now() >= deadline AS due FROM auction WHERE id=$1 FOR UPDATE', [auctionId])).rows[0];
    if (!a) throw fail('auction not found', 404);
    if (a.state !== 'open') return 'already_closed';
    if (!a.due) return 'not_due';
    const debCcy = a.debtor_currency.trim(); const crCcy = a.creditor_currency.trim();
    const bids = (await tx.query<{ id: string; provider_adapter: string; sealed: Buffer | null; key_id: string | null; status: string; submitted_at: Date }>(
      "SELECT id, provider_adapter, sealed, key_id, status, submitted_at FROM auction_bid WHERE auction_id=$1 AND status='sealed' ORDER BY provider_adapter", [auctionId])).rows;
    const valid: Array<{ id: string; adapter: string; debit: bigint; at: Date }> = [];
    for (const b of bids) {
      let opened: { debit: string; currency: string; validUntil: string } | null = null;
      try { opened = decryptJson(d.fieldKeys, b.key_id!, b.sealed!, key('auction', auctionId, b.provider_adapter)); } catch { /* unreadable */ }
      const exclude = async (reason: string, debit?: bigint) => { await tx.query("UPDATE auction_bid SET status='excluded', reason=$2, debit_amount=$3 WHERE id=$1", [b.id, reason, debit?.toString() ?? null]); };
      if (!opened) { await exclude('the sealed bid could not be opened'); continue; }
      const debit = BigInt(opened.debit);
      if (opened.currency !== debCcy) { await exclude(`bid is in ${opened.currency}, not ${debCcy}`, debit > 0n ? debit : undefined); continue; }
      if (debit <= 0n) { await exclude('bid is not a positive amount'); continue; }
      if (debit > BigInt(a.reserve_debit)) { await exclude('dearer than the reserve', debit); continue; }
      if (new Date(opened.validUntil).getTime() <= Date.now()) { await exclude('the bid expired before the auction closed', debit); continue; }
      const ok = (await tx.query<{ ok: boolean }>('SELECT lp_approved($1,$2,$3, now()) AS ok', [b.provider_adapter, debCcy, crCcy])).rows[0]!.ok;
      if (!ok) { await exclude('the provider is no longer approved or licensed', debit); continue; }
      await tx.query("UPDATE auction_bid SET status='valid', debit_amount=$2, valid_until=$3 WHERE id=$1", [b.id, debit.toString(), opened.validUntil]);
      valid.push({ id: b.id, adapter: b.provider_adapter, debit, at: b.submitted_at });
    }
    // lowest all-in debit wins; a tie goes to the earlier bid, then to the provider key, so the result never depends on luck
    valid.sort((x, y) => (x.debit < y.debit ? -1 : x.debit > y.debit ? 1 : x.at.getTime() - y.at.getTime() || x.adapter.localeCompare(y.adapter)));
    const win = valid[0];
    if (!win) {
      await tx.query("UPDATE auction SET state='no_award', closed_at=now() WHERE id=$1", [auctionId]);
      await tx.query('INSERT INTO ops_exception (kind, payment_id, details, dedupe_key) VALUES ($1,NULL,$2,$3) ON CONFLICT (dedupe_key) DO NOTHING',
        ['auction_no_award', JSON.stringify({ batch: a.batch_id, auction: auctionId, note: 'no valid bid; the residual goes by its planned route' }), key('noaward', auctionId)]);
      await appendAudit(tx, { actorId: 'system', actorRole: null, action: 'auction.no_award', entityType: 'netting_batch', entityId: a.batch_id, payload: { auctionId } });
      return 'no_award';
    }
    await tx.query("UPDATE auction SET state='awarded', winner_bid_id=$2, winner_adapter=$3, winning_debit=$4, closed_at=now() WHERE id=$1", [auctionId, win.id, win.adapter, win.debit.toString()]);
    await tx.query("UPDATE settlement_transfer SET rail='auction', auction_id=$2, provider_adapter=$3, agreed_debit=$4, idempotency_key=$5 WHERE id=$1",
      [a.transfer_id, auctionId, win.adapter, win.debit.toString(), key('residual', a.batch_id, 'auction')]);
    await appendAudit(tx, { actorId: 'system', actorRole: null, action: 'auction.awarded', entityType: 'netting_batch', entityId: a.batch_id,
      payload: { auctionId, winner: win.adapter, debit: win.debit.toString(), bids: valid.length, reserve: a.reserve_debit } });
    return 'awarded';
  }, { kind: 'staff' });
}

/** The sweep: close every auction whose deadline has passed. */
export async function closeDueAuctions(d: SettlementDeps): Promise<number> {
  const due = await d.db.query<{ id: string }>("SELECT id FROM auction WHERE state='open' AND now() >= deadline ORDER BY deadline");
  let n = 0;
  for (const a of due.rows) { const r = await closeAuction(d, a.id).catch(() => 'not_due'); if (r === 'awarded' || r === 'no_award') n++; }
  return n;
}
