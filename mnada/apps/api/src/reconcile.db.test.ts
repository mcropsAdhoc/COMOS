import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money } from '@mnada/shared';
import { listExceptions, resolveException } from './exceptions.js';
import { getPayment } from './payments.js';
import { reconcileStatements } from './statements.js';
import { TEST_DB_URL } from './test-db.js';
import { createFlowHarness } from './test-flows.js';
import { ops } from './test-fixtures.js';

const EPOCH = new Date(0);
const BREAKS = "('statement_amount_mismatch','unknown_statement_line','missing_from_statement','position_break','statement_ahead_of_ledger')";

describe.skipIf(!TEST_DB_URL)('M4: statement import and reconciliation', () => {
  let h: Awaited<ReturnType<typeof createFlowHarness>>;
  beforeAll(async () => { h = await createFlowHarness(); });
  afterAll(async () => { h.restoreRates(); await h.drop(); });
  const recon = (key: 'sim-bank-ug' | 'sim-bank-ke') => reconcileStatements(h.d, key, EPOCH, new Date(Date.now() + 3_600_000), 'ops-1');
  const count = async (sql: string) => (await h.db.query(sql)).rows[0].n as number;

  it('a clean period reconciles to the minor unit: every line matched, every payment RECONCILED, no breaks', async () => {
    // 0%, 45% and 100% offset scenarios all moved real (simulated) money, collections, payouts and residual transfers
    await h.pay('ugke', 10_000_000n); await h.net(); await h.settleAll();
    await h.pay('ugke', 10_000_000n); await h.pay('keug', 45_000_000n); await h.net(); await h.settleAll();
    await h.pay('ugke', 10_000_000n); await h.pay('keug', 100_000_000n); await h.net();
    expect(await count("SELECT count(*)::int AS n FROM payment WHERE state='PAID'")).toBe(5);

    const a = await recon('sim-bank-ug'); const b = await recon('sim-bank-ke');
    expect(a.exceptions + b.exceptions).toBe(0);
    expect(a.positionBreaks + b.positionBreaks).toBe(0);
    expect(a.reconciledPayments + b.reconciledPayments).toBe(5);
    expect(await count("SELECT count(*)::int AS n FROM payment WHERE state='PAID'")).toBe(0);
    expect(await count("SELECT count(*)::int AS n FROM payment WHERE state='RECONCILED'")).toBe(5);
    expect(await count("SELECT count(*)::int AS n FROM statement_line WHERE match_state <> 'matched'")).toBe(0);
    expect(await count(`SELECT count(*)::int AS n FROM ops_exception WHERE kind IN ${BREAKS}`)).toBe(0);
    // residual transfers are on both statements: the sender's debit and the receiver's credit
    expect(await count("SELECT count(*)::int AS n FROM statement_line WHERE matched_kind IN ('residual','residual_credit')")).toBe(4);
    await h.healthy();
  });

  it('importing the same statement again changes nothing', async () => {
    const lines = await count('SELECT count(*)::int AS n FROM statement_line');
    const again = await recon('sim-bank-ke');
    expect(again).toMatchObject({ newLines: 0, matched: 0, exceptions: 0, reconciledPayments: 0, positionBreaks: 0 });
    expect(await count('SELECT count(*)::int AS n FROM statement_line')).toBe(lines);
  });

  it('INJECTED MISMATCH: a partner statement that is one minor unit off is surfaced, and that payment is not reconciled', async () => {
    h.ke.next('statement_mismatch');                                  // Kenya will report its next payout one minor unit short
    const bad = await h.pay('ugke', 10_000_000n);
    const good = await h.pay('ugke', 10_000_000n);
    const a = await recon('sim-bank-ug'); const b = await recon('sim-bank-ke');
    expect(b.exceptions).toBe(1); expect(b.positionBreaks).toBe(1); expect(a.exceptions + a.positionBreaks).toBe(0);
    const m = (await h.exceptionsOf('statement_amount_mismatch')).at(-1) as { ours: { amount: string }; theirs: { amount: string }; kind: string; paymentId: string };
    expect(m.kind).toBe('payout'); expect(m.paymentId).toBe(bad.id);
    expect(BigInt(m.ours.amount) - BigInt(m.theirs.amount)).toBe(1n);
    expect((await h.exceptionsOf('position_break')).at(-1)).toMatchObject({ currency: 'KES', difference: '1' })   // statement minus ledger: Kenya reported one unit LESS outflow;
    expect((await getPayment(h.db, bad.id)).state).toBe('PAID');          // not reconciled while a line is in doubt
    expect((await getPayment(h.db, good.id)).state).toBe('RECONCILED');   // the clean one is
  });

  it('scenario 9: a partner statement shows a payment Mnada does not know about', async () => {
    h.ug.injectStatementLine({ externalRef: 'ghost-payout-1', direction: 'out', amount: money(12_345n, 'UGX'), occurredAt: new Date(), description: 'unknown payout' });
    const r = await recon('sim-bank-ug');
    expect(r.exceptions).toBe(1);
    expect((await h.exceptionsOf('unknown_statement_line')).at(-1)).toMatchObject({ adapterKey: 'sim-bank-ug', externalRef: 'ghost-payout-1', amount: '12345', direction: 'out' });
    expect((await h.db.query("SELECT match_state FROM statement_line WHERE external_ref='ghost-payout-1'")).rows[0].match_state).toBe('exception');
    expect((await h.exceptionsOf('position_break')).some((x) => x.currency === 'UGX' && x.difference === '-12345')).toBe(true);
    await recon('sim-bank-ug');                                       // running again does not pile up duplicates
    expect((await h.exceptionsOf('unknown_statement_line')).filter((x) => x.externalRef === 'ghost-payout-1')).toHaveLength(1);
  });

  it('a transfer we recorded that the partner statement leaves out is surfaced', async () => {
    const p = await h.pay('ugke', 10_000_000n);
    const ref = (await h.db.query("SELECT external_ref FROM rail_transfer WHERE payment_id=$1 AND kind='payout'", [p.id])).rows[0].external_ref as string;
    h.ke.hideFromStatement(ref);
    await recon('sim-bank-ug'); await recon('sim-bank-ke');
    expect((await h.exceptionsOf('missing_from_statement')).some((x) => x.externalRef === ref && x.paymentId === p.id)).toBe(true);
    expect((await getPayment(h.db, p.id)).state).toBe('PAID');
  });

  it('a line that shows money moved before our books say so is flagged, never silently accepted', async () => {
    const { p } = await (async () => {
      const { createPayment, transitionPaymentAs } = await import('./payments.js');
      const { advanceUntilStable } = await import('./settlement.js');
      const { approvePayment } = await import('./payments.js');
      const p = (await createPayment(h.db, { principal: h.w.maker, organisationId: h.w.orgId, beneficiaryId: h.w.beneficiaryId, amount: money(10_000_000n, 'UGX'), sourceCountry: 'UG', destinationCountry: 'KE', rail: 'local_netting', idempotencyKey: `k-${Math.random()}` })).value;
      await transitionPaymentAs(h.db, h.w.maker, { paymentId: p.id, to: 'SUBMITTED', idempotencyKey: `s-${p.id}` });
      await advanceUntilStable(h.d, p.id); await approvePayment(h.db, h.w.approver, { paymentId: p.id, idempotencyKey: `a-${p.id}` }); await advanceUntilStable(h.d, p.id);
      return { p };
    })();
    h.ug.buyerPays(h.ug.refFor(`collection:${p.id}`)!, money(10_000_000n, 'UGX'));   // the partner has the money; we have not processed it yet
    await recon('sim-bank-ug');
    expect((await h.exceptionsOf('statement_ahead_of_ledger')).some((x) => x.paymentId === p.id)).toBe(true);
  });

  it('statement lines are immutable: what the partner reported stays as reported', async () => {
    await expect(h.db.query('UPDATE statement_line SET amount = 1')).rejects.toThrow(/immutable/);
    await expect(h.db.query('DELETE FROM statement_line')).rejects.toThrow(/never deleted/);
    await expect(h.db.query("UPDATE statement_line SET match_state='unmatched' WHERE match_state='matched'")).rejects.toThrow(/stays matched/);
  });

  it('the exception queue is paginated and resolvable by the people who may, with a reason, once', async () => {
    const all = await listExceptions(h.db, ops, { status: 'open', limit: 2 });
    expect(all.items).toHaveLength(2); expect(all.nextCursor).not.toBeNull();
    const page2 = await listExceptions(h.db, ops, { status: 'open', limit: 2, cursor: all.nextCursor! });
    expect(page2.items.every((x) => !all.items.some((y) => y.id === x.id))).toBe(true);        // no overlap
    const everything = await listExceptions(h.db, ops, { status: 'open', limit: 200 });
    expect(everything.nextCursor).toBeNull();
    expect((await listExceptions(h.db, ops, { kind: 'unknown_statement_line' })).items.every((x) => x.kind === 'unknown_statement_line')).toBe(true);
    await expect(listExceptions(h.db, h.w.maker, {})).rejects.toThrow();                         // a business user cannot see the queue
    await expect(listExceptions(h.db, ops, { cursor: 'not-a-cursor' })).rejects.toThrow(/cursor/);
    await expect(resolveException(h.db, ops, all.items[0]!.id, 'x')).rejects.toThrow(/written resolution/);
    const done = await resolveException(h.db, ops, all.items[0]!.id, 'checked with the partner; statement corrected');
    expect(done).toMatchObject({ resolvedBy: 'ops-1' });
    await expect(resolveException(h.db, ops, all.items[0]!.id, 'again, with a reason')).rejects.toThrow(/already resolved/);
    expect((await listExceptions(h.db, ops, { status: 'resolved' })).items.map((x) => x.id)).toContain(all.items[0]!.id);
    expect((await listExceptions(h.db, ops, { status: 'open', limit: 200 })).items.map((x) => x.id)).not.toContain(all.items[0]!.id);
  });
});
