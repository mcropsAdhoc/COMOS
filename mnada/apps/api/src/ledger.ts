import { LedgerError, type LedgerEntry, rebuildBalances, reverseEntries, validateJournal } from '@mnada/ledger';
import { type CurrencyCode, type Money, money } from '@mnada/shared';
import type { Queryable } from './db.js';
import { appendAudit } from './audit.js';
import { requestHash } from './idempotency.js';

export type AccountKind = 'partner_position' | 'payable' | 'fee_income' | 'fx_position' | 'suspense';

export class InsufficientLiquidityError extends Error {
  constructor(public readonly available: bigint, public readonly requested: bigint) {
    super(`insufficient liquidity: available ${available}, requested ${requested}`);
    this.name = 'InsufficientLiquidityError';
  }
}
export class JournalKeyConflictError extends Error {
  constructor(key: string) { super(`journal key ${key} already used with different entries`); this.name = 'JournalKeyConflictError'; }
}

/** Finds or creates an account by code. Accounts are immutable, so an existing one is read, never updated. */
export async function createAccount(tx: Queryable, code: string, currency: CurrencyCode, kind: AccountKind): Promise<string> {
  await tx.query('INSERT INTO ledger_account (code, currency, kind) VALUES ($1,$2,$3) ON CONFLICT (code) DO NOTHING', [code, currency, kind]);
  const r = await tx.query<{ id: string; currency: string; kind: string }>('SELECT id, currency, kind FROM ledger_account WHERE code = $1', [code]);
  const row = r.rows[0]!;
  if (row.currency.trim() !== currency || row.kind !== kind) throw new LedgerError(`account ${code} exists with a different currency or kind`);
  return row.id;
}

export interface PostJournalInput {
  idempotencyKey: string;
  description: string;
  entries: readonly LedgerEntry[];
  paymentId?: string;
  actorId?: string;
  reversesJournalId?: string;
}
export interface PostedJournal { id: string; replayed: boolean }

const entriesHash = (entries: readonly LedgerEntry[]) =>
  requestHash(entries.map((e) => ({ a: e.accountId, c: e.currency, m: e.amount })));

/**
 * Posts one balanced journal in the caller's transaction and records an audit event.
 * Replaying the same key with the same entries returns the original journal and writes nothing.
 */
export async function postJournal(tx: Queryable, input: PostJournalInput): Promise<PostedJournal> {
  validateJournal(input.entries);
  const existing = await tx.query<{ id: string }>('SELECT id FROM journal WHERE idempotency_key = $1', [input.idempotencyKey]);
  if (existing.rows[0]) {
    const stored = await journalEntries(tx, existing.rows[0].id);
    if (entriesHash(stored) !== entriesHash(input.entries)) throw new JournalKeyConflictError(input.idempotencyKey);
    return { id: existing.rows[0].id, replayed: true };
  }
  // Lock order, always: pools, then balance rows sorted by account. Two journals touching the same accounts can then never wait on each other
  // in opposite orders, and the commit-time pool check finds its lock already held.
  const accountIds = [...new Set(input.entries.map((e) => e.accountId))].sort();
  await tx.query('SELECT 1 FROM pool_account WHERE ledger_account_id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [accountIds]);
  await tx.query('SELECT 1 FROM ledger_balance WHERE account_id = ANY($1::uuid[]) ORDER BY account_id FOR UPDATE', [accountIds]);
  const j = await tx.query<{ id: string }>(
    `INSERT INTO journal (idempotency_key, description, payment_id, reverses_journal_id, created_by)
     VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [input.idempotencyKey, input.description, input.paymentId ?? null, input.reversesJournalId ?? null, input.actorId ?? null]);
  const id = j.rows[0]!.id;
  for (const e of input.entries) {
    await tx.query('INSERT INTO entry (journal_id, account_id, currency, amount) VALUES ($1,$2,$3,$4)', [id, e.accountId, e.currency, e.amount.toString()]);
  }
  await appendAudit(tx, {
    actorId: input.actorId ?? null, actorRole: null, action: 'ledger.journal_posted', entityType: 'journal', entityId: id,
    payload: { entries: input.entries.length, paymentId: input.paymentId ?? null, reverses: input.reversesJournalId ?? null },
  });
  return { id, replayed: false };
}

export async function journalEntries(tx: Queryable, journalId: string): Promise<LedgerEntry[]> {
  const r = await tx.query<{ account_id: string; currency: CurrencyCode; amount: string }>(
    'SELECT account_id, currency, amount FROM entry WHERE journal_id = $1 ORDER BY id', [journalId]);
  return r.rows.map((x) => ({ accountId: x.account_id, currency: x.currency, amount: BigInt(x.amount) }));
}

/** A correction is a new journal with negated entries (R6). A journal can be reversed once. */
export async function reverseJournal(tx: Queryable, journalId: string, idempotencyKey: string, actorId?: string): Promise<PostedJournal> {
  const original = await journalEntries(tx, journalId);
  if (original.length === 0) throw new LedgerError(`journal ${journalId} not found`);
  const done = await tx.query<{ id: string }>('SELECT id FROM journal WHERE reverses_journal_id = $1', [journalId]);
  if (done.rows[0] && !(await tx.query('SELECT 1 FROM journal WHERE id=$1 AND idempotency_key=$2', [done.rows[0].id, idempotencyKey])).rowCount) {
    throw new LedgerError(`journal ${journalId} is already reversed`);
  }
  return postJournal(tx, {
    idempotencyKey, description: `reversal of ${journalId}`, entries: reverseEntries(original),
    reversesJournalId: journalId, ...(actorId ? { actorId } : {}),
  });
}

export async function getBalance(tx: Queryable, accountId: string): Promise<Money> {
  const r = await tx.query<{ balance: string; currency: CurrencyCode }>(
    'SELECT b.balance, a.currency FROM ledger_balance b JOIN ledger_account a ON a.id = b.account_id WHERE b.account_id = $1', [accountId]);
  if (!r.rows[0]) throw new LedgerError(`account ${accountId} not found`);
  return money(BigInt(r.rows[0].balance), r.rows[0].currency);
}

/** Invariant 4: returns accounts whose stored balance differs from the rebuilt one (empty = healthy). */
export async function balanceMismatches(tx: Queryable): Promise<Array<{ accountId: string; stored: bigint; rebuilt: bigint }>> {
  const entries = await tx.query<{ account_id: string; amount: string }>('SELECT account_id, amount FROM entry');
  const rebuilt = rebuildBalances(entries.rows.map((r) => ({ accountId: r.account_id, amount: BigInt(r.amount) })));
  const stored = await tx.query<{ account_id: string; balance: string }>('SELECT account_id, balance FROM ledger_balance');
  const out = [];
  for (const s of stored.rows) {
    const rb = rebuilt.get(s.account_id) ?? 0n;
    if (rb !== BigInt(s.balance)) out.push({ accountId: s.account_id, stored: BigInt(s.balance), rebuilt: rb });
  }
  return out;
}

/** Invariant 1 over the whole book: journals that do not sum to zero in some currency (empty = healthy). */
export async function unbalancedJournals(tx: Queryable): Promise<string[]> {
  const r = await tx.query<{ journal_id: string }>('SELECT journal_id FROM entry GROUP BY journal_id, currency HAVING sum(amount) <> 0');
  return r.rows.map((x) => x.journal_id);
}

// ------------------------------------------------------------------ pools and reservations
export interface Pool { id: string; ledgerAccountId: string; currency: CurrencyCode }

export async function createPool(tx: Queryable, partnerRef: string, currency: CurrencyCode, minimumLevel = 0n): Promise<Pool> {
  const acct = await createAccount(tx, `pool:${partnerRef}:${currency}`, currency, 'partner_position');
  const r = await tx.query<{ id: string }>(
    `WITH ins AS (INSERT INTO pool_account (partner_ref, currency, ledger_account_id, minimum_level) VALUES ($1,$2,$3,$4)
                  ON CONFLICT (partner_ref, currency) DO NOTHING RETURNING id)
     SELECT id FROM ins UNION ALL SELECT id FROM pool_account WHERE partner_ref = $1 AND currency = $2 LIMIT 1`,
    [partnerRef, currency, acct, minimumLevel.toString()]);
  return { id: r.rows[0]!.id, ledgerAccountId: acct, currency };
}

export async function poolAvailableAmount(tx: Queryable, poolId: string): Promise<bigint> {
  const r = await tx.query<{ avail: string }>(
    `SELECT lb.balance - COALESCE((SELECT sum(r.amount) FROM reservation r WHERE r.pool_id = p.id AND r.state='active'),0) AS avail
       FROM pool_account p JOIN ledger_balance lb ON lb.account_id = p.ledger_account_id WHERE p.id = $1`, [poolId]);
  if (!r.rows[0]) throw new LedgerError(`pool ${poolId} not found`);
  return BigInt(r.rows[0].avail);
}

/** True when available liquidity has fallen below the pool's configured minimum (alert, and stop quoting). */
export async function poolBelowMinimum(tx: Queryable, poolId: string): Promise<boolean> {
  const min = await tx.query<{ minimum_level: string }>('SELECT minimum_level FROM pool_account WHERE id=$1', [poolId]);
  return (await poolAvailableAmount(tx, poolId)) < BigInt(min.rows[0]!.minimum_level);
}

export interface ReservationRow { id: string; state: string; amount: bigint; replayed: boolean }

/** Reserve before payout. Idempotent per (payment, pool) while a reservation is live; a released one may be replaced. Locks the pool row so concurrent reservations cannot oversell. */
export async function reserve(tx: Queryable, poolId: string, paymentId: string, amount: bigint, expiresAt: Date): Promise<ReservationRow> {
  if (amount <= 0n) throw new LedgerError('reservation amount must be positive');
  await tx.query('SELECT 1 FROM pool_account WHERE id = $1 FOR UPDATE', [poolId]);
  const ex = await tx.query<{ id: string; state: string; amount: string }>("SELECT id, state, amount FROM reservation WHERE pool_id=$1 AND payment_id=$2 AND state IN ('active','consumed')", [poolId, paymentId]);
  if (ex.rows[0]) return { id: ex.rows[0].id, state: ex.rows[0].state, amount: BigInt(ex.rows[0].amount), replayed: true };
  const available = await poolAvailableAmount(tx, poolId);
  if (available < amount) throw new InsufficientLiquidityError(available, amount);
  const r = await tx.query<{ id: string }>(
    'INSERT INTO reservation (pool_id, payment_id, amount, expires_at) VALUES ($1,$2,$3,$4) RETURNING id', [poolId, paymentId, amount.toString(), expiresAt]);
  await appendAudit(tx, { actorId: null, actorRole: null, action: 'reservation.created', entityType: 'reservation', entityId: r.rows[0]!.id, payload: { paymentId, poolId } });
  return { id: r.rows[0]!.id, state: 'active', amount, replayed: false };
}

/** Release on failure or expiry. Releasing a released reservation is a no-op; a consumed one cannot be released. */
export async function releaseReservation(tx: Queryable, reservationId: string, reason: string): Promise<void> {
  const r = await tx.query<{ state: string; pool_id: string }>('SELECT state, pool_id FROM reservation WHERE id=$1 FOR UPDATE', [reservationId]);
  const state = r.rows[0]?.state;
  if (!state) throw new LedgerError(`reservation ${reservationId} not found`);
  await tx.query('SELECT 1 FROM pool_account WHERE id=$1 FOR UPDATE', [r.rows[0]!.pool_id]);   // reservation, then pool, then audit: the same order as everything else
  if (state === 'released') return;
  if (state === 'consumed') throw new LedgerError('a consumed reservation cannot be released');
  await tx.query("UPDATE reservation SET state='released' WHERE id=$1", [reservationId]);
  await appendAudit(tx, { actorId: null, actorRole: null, action: 'reservation.released', entityType: 'reservation', entityId: reservationId, payload: { reason } });
}

/** Releases every active reservation past its expiry. Returns how many were released. */
export async function releaseExpired(tx: Queryable, now: Date): Promise<number> {
  const r = await tx.query<{ id: string }>("SELECT id FROM reservation WHERE state='active' AND expires_at <= $1 ORDER BY id FOR UPDATE", [now]);
  for (const row of r.rows) await releaseReservation(tx, row.id, 'expired');
  return r.rows.length;
}

/**
 * Pays out against a reservation: marks it consumed and posts the payout journal in one transaction,
 * so liquidity never double-counts (reserved and spent) and never vanishes.
 */
export async function consumeReservation(tx: Queryable, reservationId: string, payout: Omit<PostJournalInput, 'paymentId'> & { paymentId: string }): Promise<PostedJournal> {
  const r = await tx.query<{ state: string; pool_id: string; payment_id: string }>('SELECT state, pool_id, payment_id FROM reservation WHERE id=$1 FOR UPDATE', [reservationId]);
  const row = r.rows[0];
  if (!row) throw new LedgerError(`reservation ${reservationId} not found`);
  if (row.payment_id !== payout.paymentId) throw new LedgerError('reservation belongs to a different payment');
  const posted = await postJournal(tx, payout);
  if (row.state === 'active') {
    await tx.query("UPDATE reservation SET state='consumed' WHERE id=$1", [reservationId]);
  } else if (!(row.state === 'consumed' && posted.replayed)) {
    throw new LedgerError(`reservation is ${row.state}; it cannot be consumed`);
  }
  return posted;
}

export interface AsOfBalance { code: string; currency: string; balance: bigint; kind: string }
/**
 * What the books said at a past moment, rebuilt from the append-only journals: every entry in a journal created at or before `at`, summed per account.
 * Exact, because entries are never changed or removed (R6). It answers "what was true then", from the data as it is NOW: it cannot recover rows that have since
 * been lost, and it is not point-in-time recovery of the database. Pool balances here are positions at partners, as at the time.
 */
export async function balancesAsOf(q: Queryable, at: Date): Promise<AsOfBalance[]> {
  const r = await q.query<{ code: string; currency: string; kind: string; balance: string }>(
    `SELECT a.code, a.currency, a.kind, COALESCE(sum(e.amount), 0)::text AS balance
       FROM ledger_account a
       LEFT JOIN entry e ON e.account_id = a.id AND EXISTS (SELECT 1 FROM journal j WHERE j.id = e.journal_id AND j.created_at <= $1)
      WHERE a.created_at <= $1 OR EXISTS (SELECT 1 FROM entry e2 JOIN journal j2 ON j2.id = e2.journal_id WHERE e2.account_id = a.id AND j2.created_at <= $1)
      GROUP BY a.code, a.currency, a.kind ORDER BY a.code`, [at]);
  return r.rows.map((x) => ({ code: x.code, currency: x.currency.trim(), kind: x.kind, balance: BigInt(x.balance) }));
}
