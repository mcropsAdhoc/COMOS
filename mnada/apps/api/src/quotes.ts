import type { FxRateProvider } from '@mnada/adapters';
import type { Rail } from '@mnada/policy';
import { type CurrencyCode, decimalsOf, type Money, money, mulBps, mulRatio } from '@mnada/shared';
import { currentFeeBps } from './fees.js';
import { type Db, type Queryable, withTransaction } from './db.js';
import { poolFor } from './accounts.js';
import { poolAvailableAmount } from './ledger.js';
import { applyTransition, getPayment, policyGate } from './payments.js';

export type QuoteRefusal = 'wrong_state' | 'fx_unavailable' | 'fx_stale' | 'no_fee' | 'no_partner' | 'liquidity_short' | 'amount_too_small' | 'no_corridor';
/** A refused quote is a normal outcome (e.g. a short pool stops quoting that direction), not a crash. */
export class QuoteRefusedError extends Error {
  constructor(public readonly code: QuoteRefusal, message: string) { super(message); this.name = 'QuoteRefusedError'; }
}

export interface QuoteView {
  id: string; paymentId: string;
  source: { amount: string; currency: CurrencyCode };
  fee: { amount: string; currency: CurrencyCode; bps: number };
  net: { amount: string; currency: CurrencyCode };
  destination: { amount: string; currency: CurrencyCode };
  rate: string; rateSource: string; rateAsOf: Date; rail: Rail; policyVersion: string; expiresAt: Date;
}

/** "0.0345" -> 345/10000. Rates are decimal strings, never floats. */
export function parseRate(text: string): { num: bigint; den: bigint } {
  const m = /^(\d+)(?:\.(\d{1,12}))?$/.exec(text);
  if (!m) throw new Error(`invalid rate "${text}"`);
  const frac = m[2] ?? '';
  const num = BigInt(m[1]! + frac);
  if (num === 0n) throw new Error('rate must be positive');
  return { num, den: 10n ** BigInt(frac.length) };
}

/** fee rounds up, destination rounds down: the customer is never promised more than the rate gives. */
export function computeQuote(source: Money, destCurrency: CurrencyCode, bps: number, rateText: string): { fee: Money; net: Money; dest: Money; num: bigint; den: bigint } {
  const fee = mulBps(source, BigInt(bps), 'up');
  const net = money(source.amount - fee.amount, source.currency);
  const { num, den } = parseRate(rateText);
  // The rate is in major units; convert to minor units (UGX 0 decimals, KES 2).
  const minorNum = num * 10n ** BigInt(decimalsOf(destCurrency));
  const minorDen = den * 10n ** BigInt(decimalsOf(source.currency));
  const dest = mulRatio(net, minorNum, minorDen, 'down');
  return { fee, net, dest: money(dest.amount, destCurrency), num: minorNum, den: minorDen };
}

export interface QuoteDeps { db: Db; fx: FxRateProvider; clock?: () => Date; quoteTtlSeconds?: number; maxRateAgeSeconds?: number }
const SYS = { id: 'system', role: 'mnada_operations' };

async function selectPartner(q: Queryable, country: string, rail: Rail, currency: CurrencyCode, at: Date): Promise<string | null> {
  const r = await q.query<{ adapter_key: string }>(
    `SELECT p.adapter_key FROM partner p JOIN pool_account pa ON pa.partner_ref = p.adapter_key AND pa.currency = $3
      WHERE p.country = $1 AND $2 = ANY (p.rails) AND p.licence_expiry >= $4::date ORDER BY p.name LIMIT 1`, [country, rail, currency, at]);
  return r.rows[0]?.adapter_key ?? null;
}

/**
 * Quotes a SCREENING (or EXPIRED) payment and moves it to QUOTED. The FX call happens before the transaction;
 * everything else (fee, liquidity check, policy gate, quote row, state change) is one atomic step.
 * If the destination pool cannot cover the payment, the quote is refused: Mnada stops quoting a direction it cannot fund.
 */
export async function quotePayment(deps: QuoteDeps, paymentId: string): Promise<QuoteView> {
  const now = deps.clock?.() ?? new Date();
  const p = await getPayment(deps.db, paymentId);
  if (p.state === 'QUOTED' && p.quoteId) return (await loadQuote(deps.db, p.quoteId))!;
  if (p.state !== 'SCREENING' && p.state !== 'EXPIRED') throw new QuoteRefusedError('wrong_state', `cannot quote a payment in ${p.state}`);
  const corridor = (await deps.db.query<{ destination_currency: string }>('SELECT destination_currency FROM corridor WHERE source_country=$1 AND destination_country=$2', [p.sourceCountry, p.destinationCountry])).rows[0];
  if (!corridor) throw new QuoteRefusedError('no_corridor', `no corridor ${p.sourceCountry}->${p.destinationCountry}`);
  const destCurrency = corridor.destination_currency.trim() as CurrencyCode;
  const source = money(BigInt(p.amount.amount), p.amount.currency);

  let rate;
  try { rate = await deps.fx.getRate({ from: source.currency, to: destCurrency }); }
  catch { throw new QuoteRefusedError('fx_unavailable', 'FX provider unavailable'); }
  const maxAge = (deps.maxRateAgeSeconds ?? 60) * 1000;
  if (now.getTime() - rate.asOf.getTime() > maxAge) throw new QuoteRefusedError('fx_stale', 'FX rate is too old to quote');

  return withTransaction(deps.db, async (tx) => {
    const cur = await tx.query<{ state: string }>('SELECT state FROM payment WHERE id=$1 FOR UPDATE', [paymentId]);
    if (cur.rows[0]?.state !== p.state) throw new QuoteRefusedError('wrong_state', 'payment changed while quoting');
    const bps = await currentFeeBps(tx, p.sourceCountry, p.destinationCountry, now);
    if (bps === null) throw new QuoteRefusedError('no_fee', 'no confirmed fee for this corridor');
    const c = computeQuote(source, destCurrency, bps, rate.rate);
    if (c.dest.amount <= 0n || c.net.amount <= 0n) throw new QuoteRefusedError('amount_too_small', 'amount is too small to quote');

    const srcPartner = await selectPartner(tx, p.sourceCountry, p.rail, source.currency, now);
    const dstPartner = await selectPartner(tx, p.destinationCountry, p.rail, destCurrency, now);
    if (!srcPartner || !dstPartner) throw new QuoteRefusedError('no_partner', 'no licensed partner with a pool for this corridor');
    const dstPool = (await poolFor(tx, dstPartner, destCurrency))!;
    if ((await poolAvailableAmount(tx, dstPool.id)) - c.dest.amount < dstPool.minimumLevel) {
      throw new QuoteRefusedError('liquidity_short', `destination liquidity is short for ${destCurrency}`);
    }

    const decision = await policyGate(tx, { ...p, amount: source }, now); // may throw PolicyDeniedError (R2/R3)

    const expiresAt = new Date(now.getTime() + (deps.quoteTtlSeconds ?? 300) * 1000);
    const q = await tx.query<{ id: string }>(
      `INSERT INTO quote (payment_id, source_amount, source_currency, fee_amount, net_amount, dest_amount, dest_currency, rate_text, rate_num, rate_den,
                          rate_source, rate_as_of, fee_bps, rail, policy_version, source_partner, dest_partner, created_at, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING id`,
      [paymentId, source.amount.toString(), source.currency, c.fee.amount.toString(), c.net.amount.toString(), c.dest.amount.toString(), destCurrency,
       rate.rate, c.num.toString(), c.den.toString(), rate.source, rate.asOf, bps, p.rail, decision.policyVersion, srcPartner, dstPartner, now, expiresAt]);
    await applyTransition(tx, { paymentId, to: 'QUOTED', actor: SYS, idempotencyKey: `quote:${q.rows[0]!.id}`, quoteId: q.rows[0]!.id, now });
    return (await loadQuote(tx, q.rows[0]!.id))!;
  });
}

type QRow = { id: string; payment_id: string; source_amount: string; source_currency: string; fee_amount: string; net_amount: string; dest_amount: string; dest_currency: string; rate_text: string; rate_source: string; rate_as_of: Date; fee_bps: number; rail: Rail; policy_version: string; expires_at: Date };
export async function loadQuote(q: Queryable, id: string): Promise<QuoteView | null> {
  const r = await q.query<QRow>('SELECT * FROM quote WHERE id=$1', [id]);
  const x = r.rows[0];
  if (!x) return null;
  const sc = x.source_currency.trim() as CurrencyCode; const dc = x.dest_currency.trim() as CurrencyCode;
  return { id: x.id, paymentId: x.payment_id, source: { amount: x.source_amount, currency: sc }, fee: { amount: x.fee_amount, currency: sc, bps: x.fee_bps },
    net: { amount: x.net_amount, currency: sc }, destination: { amount: x.dest_amount, currency: dc }, rate: x.rate_text, rateSource: x.rate_source,
    rateAsOf: x.rate_as_of, rail: x.rail, policyVersion: x.policy_version, expiresAt: x.expires_at };
}
