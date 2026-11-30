import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * The structural guarantee behind "AI can only add review flags" (plan §9): the advisory code has no way to act. If anything below ever appears in it,
 * this fails the build, whatever the intention.
 */
const ROOT = new URL('../../../', import.meta.url).pathname;
const FORBIDDEN = [
  /transitionPayment|approvePayment|createPayment|advance\(|advanceUntilStable|sweep\(/, /releaseReservation|\breserve\(|postJournal|createAccount|createPool/, /UPDATE\s+payment\b|INSERT\s+INTO\s+payment\b|DELETE\s+FROM\s+payment\b/i,
  /UPDATE\s+(ledger_|entry|journal|reservation|pool_account|settlement_|approval|organisation|membership)/i, /instruct\(|refund\(|createCollection\(|\.cancel\(/, /recordFundsReceived|handleWebhook|resolveException\(/, /setKybStatus|recordManualReview|enterApproval|confirmApproval/,
];
const files = [...readdirSync(`${ROOT}packages/insights/src`).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts')).map((f) => `packages/insights/src/${f}`), 'apps/api/src/insights.ts'];
describe('advisory intelligence cannot act', () => {
  for (const f of files) it(`${f} contains nothing that can approve, release, hold, pay, post, change a state or close an exception`, () => {
    const text = readFileSync(`${ROOT}${f}`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    for (const re of FORBIDDEN) expect(text, `${f} matches ${re}`).not.toMatch(re);
  });
  it('the package imports only the shared money types', () => {
    for (const f of files.filter((x) => x.startsWith('packages/'))) for (const m of readFileSync(`${ROOT}${f}`, 'utf8').matchAll(/from '([^']+)'/g)) expect(m[1]!.startsWith('./') || m[1] === '@mnada/shared', `${f} imports ${m[1]}`).toBe(true);
  });
  it('the only things the application layer writes are insight rows, a reviewer verdict, a review item for a person, and an audit event', () => {
    const text = readFileSync(`${ROOT}apps/api/src/insights.ts`, 'utf8');
    const writes = [...text.matchAll(/(INSERT INTO|UPDATE|DELETE FROM)\s+([a-z_]+)/gi)].map((m) => `${m[1]!.toUpperCase()} ${m[2]}`);
    expect([...new Set(writes)].sort()).toEqual(['INSERT INTO insight', 'INSERT INTO insight_feedback', 'INSERT INTO ops_exception']);
  });
});
