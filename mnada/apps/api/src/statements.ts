import type { StatementLine } from '@mnada/adapters';
import type { CurrencyCode } from '@mnada/shared';
import type pg from 'pg';
import { appendAudit } from './audit.js';
import { type Db, withTransaction } from './db.js';
import { applyTransition } from './payments.js';
import type { SettlementDeps } from './settlement.js';

const key = (...p: string[]) => p.join(':');
const SYS = { id: 'system', role: 'mnada_operations' };

export interface ReconcileSummary {
  imported: number; newLines: number; matched: number; exceptions: number; reconciledPayments: number; positionBreaks: number;
}

async function raise(tx: pg.PoolClient, kind: string, paymentId: string | null, details: Record<string, unknown>, dedupe: string): Promise<void> {
  await tx.query('INSERT INTO ops_exception (kind, payment_id, details, dedupe_key) VALUES ($1,$2,$3,$4) ON CONFLICT (dedupe_key) DO NOTHING', [kind, paymentId, JSON.stringify(details), dedupe]);
}

interface Known { kind: 'collection' | 'payout' | 'refund' | 'residual' | 'residual_credit'; id: string; paymentId: string | null; direction: 'in' | 'out'; amount: bigint; currency: string; final: boolean }

/** What we believe a statement line should be: the transfer it refers to, with the amount WE recorded. */
async function expectedFor(tx: pg.PoolClient, adapterKey: string, ref: string): Promise<Known | null> {
  const t = (await tx.query<{ id: string; payment_id: string; kind: 'collection' | 'payout' | 'refund'; state: string; amount: string; settled_amount: string | null; currency: string }>(
    'SELECT id, payment_id, kind, state, amount, settled_amount, currency FROM rail_transfer WHERE adapter_key=$1 AND external_ref=$2', [adapterKey, ref])).rows[0];
  if (t) {
    const amount = t.kind === 'refund' ? t.amount : (t.settled_amount ?? t.amount);
    return { kind: t.kind, id: t.id, paymentId: t.payment_id, direction: t.kind === 'collection' ? 'in' : 'out', amount: BigInt(amount), currency: t.currency.trim(), final: t.state === 'succeeded' };
  }
  const r = (await tx.query<{ id: string; state: string; debited_amount: string | null; debtor_currency: string }>(
    'SELECT id, state, debited_amount, debtor_currency FROM settlement_transfer WHERE debtor_adapter=$1 AND external_ref=$2', [adapterKey, ref])).rows[0];
  if (r) return { kind: 'residual', id: r.id, paymentId: null, direction: 'out', amount: BigInt(r.debited_amount ?? 0), currency: r.debtor_currency.trim(), final: r.state === 'succeeded' && r.debited_amount !== null };
  const lp = (await tx.query<{ id: string; state: string; debited_amount: string | null; debtor_currency: string }>(
    'SELECT id, state, debited_amount, debtor_currency FROM settlement_transfer WHERE provider_adapter=$1 AND external_ref=$2', [adapterKey, ref])).rows[0];
  if (lp) return { kind: 'residual', id: lp.id, paymentId: null, direction: 'out', amount: BigInt(lp.debited_amount ?? 0), currency: lp.debtor_currency.trim(), final: lp.state === 'succeeded' && lp.debited_amount !== null };
  if (ref.endsWith(':debit')) { // the debtor partner's side of a transfer a liquidity provider executed for it
    const x = (await tx.query<{ id: string; state: string; debited_amount: string | null; debtor_currency: string }>(
      'SELECT id, state, debited_amount, debtor_currency FROM settlement_transfer WHERE debtor_adapter=$1 AND provider_adapter IS NOT NULL AND external_ref=$2', [adapterKey, ref.slice(0, -':debit'.length)])).rows[0];
    if (x) return { kind: 'residual', id: x.id, paymentId: null, direction: 'out', amount: BigInt(x.debited_amount ?? 0), currency: x.debtor_currency.trim(), final: x.state === 'succeeded' && x.debited_amount !== null };
  }
  if (ref.endsWith(':credit')) { // the receiving partner's side of a residual transfer
    const c = (await tx.query<{ id: string; state: string; settled_amount: string | null; creditor_currency: string }>(
      'SELECT id, state, settled_amount, creditor_currency FROM settlement_transfer WHERE creditor_adapter=$1 AND external_ref=$2', [adapterKey, ref.slice(0, -':credit'.length)])).rows[0];
    if (c) return { kind: 'residual_credit', id: c.id, paymentId: null, direction: 'in', amount: BigInt(c.settled_amount ?? 0), currency: c.creditor_currency.trim(), final: c.state === 'succeeded' && c.settled_amount !== null };
  }
  return null;
}

/**
 * Daily reconciliation for one partner (plan §4: "reconcile it against partner statements daily"). Imports the statement
 * (idempotent), matches every line to a transfer we know, to the minor unit, and surfaces everything that does not fit:
 * unknown lines, different amounts, lines ahead of our ledger, our transfers missing from the statement, and a pool whose
 * ledger movement differs from the statement's. A payment is RECONCILED only when both its collection and payout matched.
 */
export async function reconcileStatements(d: SettlementDeps, adapterKey: string, from: Date, to: Date, actor = 'system'): Promise<ReconcileSummary> {
  const lines: StatementLine[] = await d.adapters.payout(adapterKey).statement(from, to);
  return withTransaction(d.db, async (tx) => {
    const imp = (await tx.query<{ id: string }>('INSERT INTO statement_import (adapter_key, period_from, period_to, line_count, new_lines, imported_by) VALUES ($1,$2,$3,$4,0,$5) RETURNING id', [adapterKey, from, to, lines.length, actor])).rows[0]!.id;
    let newLines = 0;
    for (const l of lines) {
      const r = await tx.query(
        `INSERT INTO statement_line (import_id, adapter_key, external_ref, idempotency_key, direction, amount, currency, occurred_at, description)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (adapter_key, external_ref) DO NOTHING`,
        [imp, adapterKey, l.externalRef, l.idempotencyKey ?? null, l.direction, l.amount.amount.toString(), l.amount.currency, l.occurredAt, l.description]);
      newLines += r.rowCount ?? 0;
    }
    await tx.query('UPDATE statement_import SET new_lines=$2 WHERE id=$1', [imp, newLines]);

    let matched = 0, exceptions = 0;
    const open = await tx.query<{ id: string; external_ref: string; direction: string; amount: string; currency: string }>(
      "SELECT id, external_ref, direction, amount, currency FROM statement_line WHERE adapter_key=$1 AND match_state IN ('unmatched','exception') ORDER BY occurred_at, id FOR UPDATE", [adapterKey]);
    for (const l of open.rows) {
      const exp = await expectedFor(tx, adapterKey, l.external_ref);
      const theirs = { direction: l.direction, amount: l.amount, currency: l.currency.trim() };
      if (!exp) {
        // A line for a try we had CLOSED as not paid means the partner paid after all: with a fallback in place, that is a double payment.
        const ended = (await tx.query("SELECT id FROM settlement_attempt WHERE adapter_key=$1 AND external_ref=$2 AND outcome IN ('failed','cancelled')", [adapterKey, l.external_ref])).rows[0];
        if (ended) { await mark(tx, l.id, 'exception'); await raise(tx, 'paid_after_attempt_ended', null, { adapterKey, externalRef: l.external_ref, attempt: ended.id, direction: l.direction, amount: l.amount, currency: l.currency.trim() }, key('paidafter', adapterKey, l.external_ref)); exceptions++; continue; }
      }
      if (!exp) { await mark(tx, l.id, 'exception'); await raise(tx, 'unknown_statement_line', null, { adapterKey, externalRef: l.external_ref, ...theirs }, key('unk', adapterKey, l.external_ref)); exceptions++; continue; }
      if (!exp.final) { await mark(tx, l.id, 'exception'); await raise(tx, 'statement_ahead_of_ledger', exp.paymentId, { adapterKey, externalRef: l.external_ref, kind: exp.kind, ...theirs }, key('ahead', adapterKey, l.external_ref)); exceptions++; continue; }
      if (exp.direction !== l.direction || exp.currency !== theirs.currency || exp.amount !== BigInt(l.amount)) {
        await mark(tx, l.id, 'exception');
        await raise(tx, 'statement_amount_mismatch', exp.paymentId, { adapterKey, externalRef: l.external_ref, kind: exp.kind, ours: { direction: exp.direction, amount: exp.amount.toString(), currency: exp.currency }, theirs }, key('mismatch', adapterKey, l.external_ref));
        exceptions++; continue;
      }
      await tx.query("UPDATE statement_line SET match_state='matched', matched_kind=$2, matched_id=$3 WHERE id=$1", [l.id, exp.kind, exp.id]);
      matched++;
    }

    // Our final transfers that the partner's statement does not show.
    const missing = await tx.query<{ id: string; kind: string; external_ref: string; payment_id: string }>(
      `SELECT t.id, t.kind, t.external_ref, t.payment_id FROM rail_transfer t
        WHERE t.adapter_key=$1 AND t.state='succeeded' AND t.external_ref IS NOT NULL AND t.updated_at BETWEEN $2 AND $3
          AND NOT EXISTS (SELECT 1 FROM statement_line s WHERE s.adapter_key=t.adapter_key AND s.external_ref=t.external_ref)`, [adapterKey, from, to]);
    for (const m of missing.rows) { await raise(tx, 'missing_from_statement', m.payment_id, { adapterKey, externalRef: m.external_ref, kind: m.kind }, key('missing', adapterKey, m.external_ref)); exceptions++; }

    // A payment is reconciled when BOTH its collection and its payout have matched statement lines.
    const ready = await tx.query<{ id: string }>(
      `SELECT p.id FROM payment p WHERE p.state='PAID'
         AND EXISTS (SELECT 1 FROM rail_transfer t JOIN statement_line s ON s.adapter_key=t.adapter_key AND s.external_ref=t.external_ref AND s.match_state='matched' WHERE t.payment_id=p.id AND t.kind='collection')
         AND EXISTS (SELECT 1 FROM rail_transfer t JOIN statement_line s ON s.adapter_key=t.adapter_key AND s.external_ref=t.external_ref AND s.match_state='matched' WHERE t.payment_id=p.id AND t.kind='payout')
       FOR UPDATE`);
    for (const p of ready.rows) await applyTransition(tx, { paymentId: p.id, to: 'RECONCILED', actor: SYS, idempotencyKey: key('recon', p.id), reason: 'collection and payout matched partner statements', ...(d.clock ? { now: d.clock() } : {}) });

    const positionBreaks = await checkPosition(tx, adapterKey, from, to);
    await appendAudit(tx, { actorId: actor, actorRole: null, action: 'reconciliation.run', entityType: 'partner', entityId: adapterKey,
      payload: { imported: lines.length, newLines, matched, exceptions, reconciled: ready.rowCount ?? 0, positionBreaks } });
    return { imported: lines.length, newLines, matched, exceptions, reconciledPayments: ready.rowCount ?? 0, positionBreaks };
  });
}

const mark = (tx: pg.PoolClient, id: string, state: 'exception') => tx.query('UPDATE statement_line SET match_state=$2 WHERE id=$1', [id, state]);

/**
 * The ledger's movement on a partner's pool, set against the statement's net movement for the same period, per currency.
 * Opening positions (seeds) are not movements. Any difference, even one minor unit, is a break.
 */
async function checkPosition(tx: pg.PoolClient, adapterKey: string, from: Date, to: Date): Promise<number> {
  // A liquidity provider holds no position of ours (R1): the debit and credit it causes show on the two partners it serves.
  if ((await tx.query("SELECT 1 FROM partner WHERE adapter_key=$1 AND type='liquidity_provider'", [adapterKey])).rowCount) return 0;
  const stmt = await tx.query<{ currency: string; net: string }>(
    "SELECT currency, sum(CASE direction WHEN 'in' THEN amount ELSE -amount END)::text AS net FROM statement_line WHERE adapter_key=$1 AND occurred_at BETWEEN $2 AND $3 GROUP BY currency", [adapterKey, from, to]);
  const ledger = await tx.query<{ currency: string; net: string }>(
    `SELECT e.currency, sum(e.amount)::text AS net FROM entry e JOIN journal j ON j.id = e.journal_id JOIN pool_account pa ON pa.ledger_account_id = e.account_id
      WHERE pa.partner_ref = $1 AND j.created_at BETWEEN $2 AND $3 AND j.idempotency_key NOT LIKE 'seed-open:%' AND j.idempotency_key NOT LIKE 'shift-%'
      GROUP BY e.currency`, [adapterKey, from, to]);
  const s = new Map(stmt.rows.map((r) => [r.currency.trim(), BigInt(r.net)])); const l = new Map(ledger.rows.map((r) => [r.currency.trim(), BigInt(r.net)]));
  let breaks = 0;
  for (const ccy of new Set([...s.keys(), ...l.keys()])) {
    const sv = s.get(ccy) ?? 0n; const lv = l.get(ccy) ?? 0n;
    if (sv !== lv) {
      breaks++;
      await raise(tx, 'position_break', null, { adapterKey, currency: ccy as CurrencyCode, ledgerMovement: lv.toString(), statementMovement: sv.toString(), difference: (sv - lv).toString() }, key('pos', adapterKey, ccy, lv.toString(), sv.toString()));
    }
  }
  return breaks;
}

export async function listStatementLines(db: Db, adapterKey: string, state?: 'unmatched' | 'matched' | 'exception') {
  const r = await db.query('SELECT external_ref, direction, amount, currency, match_state, matched_kind FROM statement_line WHERE adapter_key=$1 AND ($2::text IS NULL OR match_state=$2) ORDER BY occurred_at', [adapterKey, state ?? null]);
  return r.rows;
}
