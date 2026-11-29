import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { verifyAuditIncremental } from './audit.js';
import type { Db } from './db.js';
import { balanceMismatches, unbalancedJournals } from './ledger.js';

export interface IntegrityCheck { name: string; ok: boolean; offenders: string[]; note: string }
export interface IntegrityReport { at: string; ok: boolean; checks: IntegrityCheck[]; durationMs: number }

const TERMINAL = "('PAID','RECONCILED','REFUNDED','REJECTED','EXPIRED')";

/**
 * Does the money still add up, and does what the database holds still tell one consistent story? This is the question a
 * restored backup must answer yes to, and the question a daily job asks of the live system. Every check is read-only and names
 * the records at fault (ids only) so a person can start from them.
 */
/** `audit: 'incremental'` re-checks only new audit events (routine); the default re-checks the whole chain. Run a full pass regularly. */
export async function runIntegrity(db: Db, opts: { migrationsDir?: string; audit?: 'full' | 'incremental' } = {}): Promise<IntegrityReport> {
  const t0 = Date.now();
  const ids = async (sql: string): Promise<string[]> => (await db.query<{ id: string }>(`${sql} LIMIT 20`)).rows.map((r) => r.id);
  const checks: IntegrityCheck[] = [];
  const add = (name: string, offenders: string[], note: string) => checks.push({ name, ok: offenders.length === 0, offenders, note });

  if (opts.audit === 'incremental') {
    const v = await verifyAuditIncremental(db, { full: false });
    add('audit_chain', v.broken === null ? [] : [`seq ${v.broken}`], `${v.mode === 'full' ? 'whole chain' : `${v.checked} new events`} re-verified: every audit event links to the one before it and its hash still matches its content`);
  } else {
    const v = await verifyAuditIncremental(db, { full: true });
    add('audit_chain', v.broken === null ? [] : [`seq ${v.broken}`], `whole chain re-verified (${v.checked} events): every audit event links to the one before it and its hash still matches its content`);
  }
  add('journals_balance', await unbalancedJournals(db), 'every journal sums to zero in every currency');
  add('stored_balances_match_entries', (await balanceMismatches(db)).map((m) => m.accountId), 'each stored balance equals the sum of its entries, rebuilt from scratch');
  add('pools_never_overdrawn', await ids(`SELECT p.id FROM pool_account p JOIN ledger_balance lb ON lb.account_id = p.ledger_account_id
    WHERE lb.balance - COALESCE((SELECT sum(r.amount) FROM reservation r WHERE r.pool_id = p.id AND r.state = 'active'), 0) < 0`), 'pool balance minus active reservations is never below zero');
  add('paid_payments_have_one_receipt_and_one_payout', await ids(`SELECT p.id FROM payment p WHERE p.state IN ('PAID','RECONCILED') AND (
      (SELECT count(*) FROM journal j WHERE j.payment_id = p.id AND j.idempotency_key = 'payout:' || p.id) <> 1
      OR (SELECT count(*) FROM journal j WHERE j.payment_id = p.id AND j.idempotency_key LIKE 'receipt:%') <> 1)`), 'a paid payment was funded once and paid out once');
  add('refunded_payments_have_one_refund', await ids(`SELECT p.id FROM payment p WHERE p.state = 'REFUNDED' AND (SELECT count(*) FROM journal j WHERE j.payment_id = p.id AND j.idempotency_key = 'refund:' || p.id) <> 1`), 'a refunded payment returned the money exactly once');
  add('finished_payments_hold_no_customer_money', await ids(`SELECT DISTINCT j.payment_id AS id FROM journal j JOIN entry e ON e.journal_id = j.id JOIN ledger_account a ON a.id = e.account_id AND a.code LIKE 'customer_funds:%'
    JOIN payment p ON p.id = j.payment_id WHERE p.state IN ('PAID','RECONCILED','REFUNDED') GROUP BY j.payment_id, e.currency HAVING sum(e.amount) <> 0`), 'once paid or refunded, the customer funds recorded for a payment net to zero');
  add('reservations_match_payment_state', await ids(`SELECT r.id FROM reservation r JOIN payment p ON p.id = r.payment_id
    WHERE (r.state = 'consumed' AND p.state NOT IN ('PAID','RECONCILED')) OR (r.state = 'active' AND p.state IN ${TERMINAL})`), 'consumed means paid; nothing finished still holds liquidity');
  add('netted_payments_are_paid', await ids(`SELECT p.id FROM netting_item n JOIN payment p ON p.id = n.payment_id WHERE p.state NOT IN ('PAID','RECONCILED')`), 'only paid payments are ever netted');
  add('settled_batches_are_closed_in_the_ledger', await ids(`SELECT b.id FROM netting_batch b WHERE b.state = 'settled' AND (b.position_a <> 0 OR b.position_b <> 0)
    AND NOT EXISTS (SELECT 1 FROM journal j WHERE j.idempotency_key = 'netting-close:' || b.id)`), 'a settled batch with a position has the journal that closed it');
  add('one_payout_per_payment', await ids(`SELECT payment_id AS id FROM rail_transfer WHERE kind = 'payout' AND state = 'succeeded' GROUP BY payment_id HAVING count(*) > 1`), 'no payment has two successful payouts');
  add('one_paid_attempt_per_transfer', await ids(`SELECT transfer_id AS id FROM settlement_attempt WHERE outcome IN ('in_flight','succeeded') GROUP BY transfer_id HAVING count(*) > 1`), 'no residual transfer has two live or paid tries');
  add('succeeded_transfers_have_a_paid_try_on_the_right_rail', await ids(`SELECT t.id FROM settlement_transfer t WHERE t.state = 'succeeded' AND EXISTS (SELECT 1 FROM settlement_attempt a WHERE a.transfer_id = t.id)
    AND NOT EXISTS (SELECT 1 FROM settlement_attempt a WHERE a.transfer_id = t.id AND a.outcome = 'succeeded' AND a.rail = t.rail)`), 'a transfer that recorded tries was paid by exactly the rail it says');
  add('fallbacks_left_nothing_behind', await ids(`SELECT t.id FROM settlement_transfer t WHERE t.fallback_from = 'stablecoin'
    AND EXISTS (SELECT 1 FROM settlement_attempt a WHERE a.transfer_id = t.id AND a.rail = 'stablecoin' AND a.outcome IN ('in_flight','succeeded'))`), 'a transfer that fell back to another rail has no stablecoin try that is live or paid');
  add('auction_prices_were_kept', await ids(`SELECT t.id FROM settlement_transfer t JOIN auction a ON a.id = t.auction_id
    WHERE t.agreed_debit IS DISTINCT FROM a.winning_debit OR t.provider_adapter IS DISTINCT FROM a.winner_adapter
       OR (t.state = 'succeeded' AND t.debited_amount IS DISTINCT FROM t.agreed_debit)`), 'an auctioned transfer was paid by the provider that won, at exactly the price it bid');
  add('awarded_auctions_picked_the_lowest_bid', await ids(`SELECT a.id FROM auction a WHERE a.state = 'awarded'
    AND a.winning_debit > (SELECT min(b.debit_amount) FROM auction_bid b WHERE b.auction_id = a.id AND b.status = 'valid')`), 'no auction was awarded to anything but the lowest valid bid');

  if (opts.migrationsDir) {
    const applied = new Map((await db.query<{ name: string; checksum: string }>('SELECT name, checksum FROM schema_migrations')).rows.map((r) => [r.name, r.checksum]));
    const drift: string[] = [];
    for (const f of (await readdir(opts.migrationsDir)).filter((x) => x.endsWith('.sql')).sort()) {
      const sum = createHash('sha256').update(await readFile(join(opts.migrationsDir, f), 'utf8')).digest('hex');
      if (applied.get(f) !== sum) drift.push(f);
    }
    add('schema_matches_migration_files', drift, 'the database was built from exactly the migration files in this release');
  }
  return { at: new Date().toISOString(), ok: checks.every((c) => c.ok), checks, durationMs: Date.now() - t0 };
}

/** Writes the result down. A failing report is also an alert (see alerts.ts), so a failure cannot be missed by not looking. */
export async function recordIntegrity(db: Db, r: IntegrityReport): Promise<void> {
  await db.query('INSERT INTO integrity_run (ok, checks, duration_ms) VALUES ($1,$2,$3)', [r.ok, JSON.stringify(r.checks), r.durationMs]);
}
