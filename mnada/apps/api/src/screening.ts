import type { ScreeningOutcome, ScreeningProvider, ScreeningRequest } from '@mnada/adapters';
import { appendAudit } from './audit.js';
import type { Principal } from './auth.js';
import { requireRole } from './authz.js';
import { type Db, withTransaction } from './db.js';

/**
 * Screens a subject and records the result. The newest result becomes the subject's status (database trigger).
 * A provider error or timeout is recorded as 'unknown', which blocks payments exactly like a hit: absence of
 * an answer is never treated as "clear".
 */
export async function screenSubject(db: Db, provider: ScreeningProvider, req: ScreeningRequest, actorId = 'system'): Promise<ScreeningOutcome> {
  let outcome: ScreeningOutcome = 'unknown';
  let reasons: string[] = [];
  try {
    const res = await provider.screen(req);
    outcome = res.outcome; reasons = res.reasons;
  } catch (err) {
    reasons = [err instanceof Error ? err.name : 'error'];
  }
  await withTransaction(db, async (tx) => {
    const r = await tx.query<{ id: string }>(
      'INSERT INTO screening_result (subject_type, subject_id, provider, outcome, reasons) VALUES ($1,$2,$3,$4,$5) RETURNING id',
      [req.subjectType, req.subjectId, provider.name, outcome, JSON.stringify(reasons)]);
    await appendAudit(tx, { actorId, actorRole: null, action: 'screening.recorded', entityType: req.subjectType, entityId: req.subjectId, payload: { outcome, provider: provider.name, resultId: r.rows[0]!.id } });
  }, { kind: 'staff' });
  return outcome;
}

/** A compliance officer's decision on a review or hit. It names the human and keeps the reason. */
export async function recordManualReview(db: Db, p: Principal, subject: { type: 'organisation' | 'beneficiary'; id: string }, outcome: Exclude<ScreeningOutcome, 'unknown'>, reason: string): Promise<void> {
  requireRole(p, 'compliance_officer');
  await withTransaction(db, async (tx) => {
    await tx.query(
      "INSERT INTO screening_result (subject_type, subject_id, provider, outcome, reasons, reviewed_by) VALUES ($1,$2,'manual',$3,$4,$5)",
      [subject.type, subject.id, outcome, JSON.stringify([reason]), p.userId]);
    await appendAudit(tx, { actorId: p.userId, actorRole: 'compliance_officer', action: 'screening.manual_review', entityType: subject.type, entityId: subject.id, payload: { outcome, reason } });
  }, { kind: 'staff' });
}

/** AI risk scoring can only add a review flag. It cannot clear, approve or release anything (plan §9). */
export async function recordAiRiskFlag(db: Db, subject: { type: 'organisation' | 'beneficiary'; id: string }, score: { value: number /* integer 0-100 */; reasons: string[]; inputs: Record<string, unknown> }): Promise<void> {
  await withTransaction(db, async (tx) => {
    await tx.query(
      "INSERT INTO screening_result (subject_type, subject_id, provider, outcome, reasons) VALUES ($1,$2,'ai_risk','review',$3)",
      [subject.type, subject.id, JSON.stringify({ score: score.value, reasons: score.reasons, inputs: score.inputs })]);
  }, { kind: 'staff' });
}
