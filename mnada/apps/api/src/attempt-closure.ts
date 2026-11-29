import { appendAudit } from './audit.js';
import type { Principal } from './auth.js';
import { requireRole } from './authz.js';
import { type Db, withTransaction } from './db.js';
import { fallbackToBank, type ST } from './netting.js';
import type { SettlementDeps } from './settlement.js';

const fail = (message: string, statusCode: number) => Object.assign(new Error(message), { statusCode });

/**
 * Closing a stuck stablecoin attempt by hand. This is the one place a person can set aside a provider's own API answer, so it is narrow:
 *  - operations write down what the provider confirmed (who, when, where it is kept), at least 30 characters;
 *  - a DIFFERENT administrator agrees (the database refuses the same person);
 *  - at that moment the system asks the provider again, and REFUSES if it reports the transfer as paid;
 *  - otherwise the attempt is closed as failed and the transfer goes to the bank rail with a new key;
 *  - if the provider pays anyway, reconciliation raises `paid_after_attempt_ended` as a possible double payment.
 */
export async function proposeAttemptClosure(db: Db, p: Principal, batchId: string, evidence: string): Promise<string> {
  requireRole(p, 'mnada_operations');
  if (evidence.trim().length < 30) throw fail('write down what the provider confirmed, who said it, when, and where it is kept (at least 30 characters)', 400);
  return withTransaction(db, async (tx) => {
    const a = (await tx.query<{ id: string }>(
      "SELECT a.id FROM settlement_attempt a JOIN settlement_transfer t ON t.id = a.transfer_id WHERE t.batch_id = $1 AND a.rail = 'stablecoin' AND a.outcome = 'in_flight'", [batchId])).rows[0];
    if (!a) throw fail('this batch has no stablecoin attempt in flight', 409);
    let id: string;
    try { id = (await tx.query<{ id: string }>('INSERT INTO attempt_closure (attempt_id, evidence, entered_by) VALUES ($1,$2,$3) RETURNING id', [a.id, evidence.trim(), p.userId])).rows[0]!.id; }
    catch (e) { if ((e as { code?: string }).code === '23505') throw fail('a closure request for this attempt is already waiting', 409); throw e; }
    await appendAudit(tx, { actorId: p.userId, actorRole: 'mnada_operations', action: 'attempt_closure.proposed', entityType: 'netting_batch', entityId: batchId, payload: { closureId: id, attemptId: a.id } });
    return id;
  }, { kind: 'staff' });
}

export async function confirmAttemptClosure(d: SettlementDeps, p: Principal, closureId: string): Promise<'closed' | 'refused'> {
  requireRole(p, 'administrator');
  const c = (await d.db.query<{ id: string; attempt_id: string; entered_by: string; outcome: string | null; evidence: string }>('SELECT * FROM attempt_closure WHERE id=$1', [closureId])).rows[0];
  if (!c) throw fail('closure request not found', 404);
  if (c.outcome) throw fail('this request has already been decided', 409);
  if (c.entered_by === p.userId) throw fail('a different person must confirm', 403);
  const st = (await d.db.query<ST & { attempt_state: string }>(
    "SELECT t.*, a.outcome AS attempt_state FROM settlement_attempt a JOIN settlement_transfer t ON t.id = a.transfer_id WHERE a.id = $1", [c.attempt_id])).rows[0]!;
  const decide = async (outcome: 'closed' | 'refused', note: string) => withTransaction(d.db, async (tx) => {
    await tx.query('UPDATE attempt_closure SET confirmed_by=$2, confirmed_at=now(), outcome=$3, note=$4 WHERE id=$1', [closureId, p.userId, outcome, note]);
    await appendAudit(tx, { actorId: p.userId, actorRole: 'administrator', action: `attempt_closure.${outcome}`, entityType: 'netting_batch', entityId: st.batch_id, payload: { closureId, note } });
  }, { kind: 'staff' });
  if (st.attempt_state !== 'in_flight') { await decide('refused', `the attempt had already ended as ${st.attempt_state}`); return 'refused'; }
  // ask the provider again, now: nothing we were told earlier counts
  const rail = d.adapters.stablecoin(st.debtor_adapter);
  let status;
  try { status = await rail.status({ idempotencyKey: st.idempotency_key, ...(st.external_ref ? { externalRef: st.external_ref } : {}) }); }
  catch { throw fail('the provider could not be asked just now: nothing was changed, try again', 503); }
  if (status.kind === 'succeeded') { await decide('refused', 'the provider reports this transfer as PAID: it will be settled normally'); return 'refused'; }
  await decide('closed', `closed on the provider's written confirmation; provider API said ${status.kind}`);
  const reason = `closed by two people on the provider's written confirmation: ${c.evidence}`;
  await withTransaction(d.db, (tx) => tx.query("UPDATE settlement_attempt SET outcome='failed', reason=$2, resolved_at=now() WHERE id=$1 AND outcome='in_flight'", [c.attempt_id, reason]), { kind: 'staff' });
  await fallbackToBank(d, st, 'failed', reason);
  return 'closed';
}

export async function listClosures(db: Db) {
  return (await db.query("SELECT c.id, t.batch_id, c.evidence, c.entered_by, c.confirmed_by, c.outcome, c.note, c.created_at FROM attempt_closure c JOIN settlement_attempt a ON a.id = c.attempt_id JOIN settlement_transfer t ON t.id = a.transfer_id ORDER BY c.created_at DESC LIMIT 50")).rows;
}
