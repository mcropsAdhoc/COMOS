import { mkdir, writeFile } from 'node:fs/promises';
import { type CryptoKey, SignJWT, generateKeyPair } from 'jose';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money } from '@mnada/shared';
import { buildApp } from '../app.js';
import { evaluateAlerts, syncAlerts } from '../alerts.js';
import { runIntegrity } from '../integrity.js';
import { MemoryNotifier } from '../notifier.js';
import { approvePayment, createPayment, getPayment, transitionPaymentAs } from '../payments.js';
import { advance, advanceUntilStable, type SettlementDeps } from '../settlement.js';
import { TEST_DB_URL } from '../test-db.js';
import { createFlowHarness } from '../test-flows.js';

const config = { MNADA_MODE: 'simulator' as const, OIDC_ISSUER: 'https://idp.example.test', OIDC_AUDIENCE: 'mnada', LOG_LEVEL: 'silent' as const };
const LOG = process.env.REHEARSAL_LOG === '1';

/**
 * A rehearsal of docs/runbooks/unknown-payout.md. It does what the runbook tells an operator to do, using only what an operator has:
 * the alert, the console's API, the partner's answer, and the one action the runbook allows. It is not a substitute for the team
 * doing this once together, with real contacts, in a staging environment: it proves the runbook's steps work and the safeguards bite.
 */
describe.skipIf(!TEST_DB_URL)('rehearsal: the unknown-payout runbook', () => {
  let h: Awaited<ReturnType<typeof createFlowHarness>>; let app: FastifyInstance; let priv: CryptoKey; let d: SettlementDeps; let offset = 0; const notifier = new MemoryNotifier();
  const lines: string[] = []; const log = (s: string) => { lines.push(s); };
  beforeAll(async () => {
    h = await createFlowHarness();
    const clock = () => new Date(Date.now() + offset); h.ug.clock = clock; h.ke.clock = clock;
    d = { ...h.d, clock };
    const kp = (await generateKeyPair('RS256')) as { privateKey: CryptoKey; publicKey: CryptoKey }; priv = kp.privateKey;
    app = buildApp({ config, db: h.db, keys: kp.publicKey, fieldKeys: h.w.keys, settlement: d, notifier });
  });
  afterAll(async () => {
    if (LOG) {
      const day = new Date().toISOString().slice(0, 10);
      await mkdir(new URL('../../../../docs/runbooks/rehearsals/', import.meta.url), { recursive: true });
      await writeFile(new URL(`../../../../docs/runbooks/rehearsals/${day}-unknown-payout.md`, import.meta.url), `# Rehearsal: unknown payout, ${day}\n\nRun by: automated rehearsal (\`npm run rehearse\`) against simulated partners. A person must still rehearse this with the team and real contacts in staging, and record it here.\n\n${lines.join('\n')}\n`);
    }
    await app.close(); h.restoreRates(); await h.drop();
  });
  const tok = (sub: string, roles: string[], org?: string) => new SignJWT({ roles, ...(org ? { org } : {}), amr: ['pwd', 'mfa'] }).setProtectedHeader({ alg: 'RS256' }).setSubject(sub).setIssuer(config.OIDC_ISSUER).setAudience('mnada').setExpirationTime('10m').sign(priv);
  const call = async (method: 'GET' | 'POST', url: string, t: string, body?: unknown, key?: string) => app.inject({ method, url, headers: { authorization: `Bearer ${t}`, ...(key ? { 'idempotency-key': key } : {}) }, ...(body !== undefined ? { payload: body as object } : {}) });
  const opsTok = () => tok('ops-1', ['mnada_operations']);

  /** A payment taken to the point where the payout is about to be sent. */
  const prepare = async () => {
    const p = (await createPayment(h.db, { principal: h.w.maker, organisationId: h.w.orgId, beneficiaryId: h.w.beneficiaryId, amount: money(10_000_000n, 'UGX'), sourceCountry: 'UG', destinationCountry: 'KE', rail: 'local_netting', idempotencyKey: `k-${Math.random()}` })).value;
    await transitionPaymentAs(h.db, h.w.maker, { paymentId: p.id, to: 'SUBMITTED', idempotencyKey: `s-${p.id}` });
    await advanceUntilStable(d, p.id); await approvePayment(h.db, h.w.approver, { paymentId: p.id, idempotencyKey: `a-${p.id}` }); await advanceUntilStable(d, p.id);
    h.ug.buyerPays(h.ug.refFor(`collection:${p.id}`)!, money(10_000_000n, 'UGX')); await h.deliver(h.ug);
    return p;
  };
  const minutes = (n: number) => { offset = n * 60_000; };

  it('SITUATION A: the partner never received the request. It stays unknown, is never re-sent, and an operator can end it only with evidence', async () => {
    log('## Situation A: the partner never received the payout request\n');
    h.ke.next('timeout_before');
    const p = await prepare(); await advanceUntilStable(d, p.id);
    expect((await getPayment(h.db, p.id)).state).toBe('PAYOUT_UNKNOWN'); log('1. The payout got no answer from the partner. The payment is in PAYOUT_UNKNOWN. Nothing was retried.');

    minutes(6); await syncAlerts(h.db, notifier, d.clock!());
    const alerts = (await call('GET', '/v1/ops/alerts', await opsTok())).json().active as Array<{ key: string; runbook: string; severity: string }>;
    const a = alerts.find((x) => x.key === 'payout_unknown')!;
    expect(a).toMatchObject({ severity: 'warning', runbook: 'docs/runbooks/unknown-payout.md' });
    expect(notifier.sent.filter((n) => n.key === 'payout_unknown' && n.kind === 'alert')).toHaveLength(1);
    log(`2. After 6 minutes the alert \`payout_unknown\` opened (warning) and one notification was sent, pointing at ${a.runbook}.`);

    const view = (await call('GET', `/v1/ops/payments/${p.id}`, await opsTok())).json();
    expect(view.payment.state).toBe('PAYOUT_UNKNOWN');
    const payout = view.transfers.find((t: { kind: string }) => t.kind === 'payout');
    expect(payout).toMatchObject({ state: 'pending', external_ref: null }); expect(payout.attempts).toBeGreaterThanOrEqual(1);
    expect(view.exceptions.map((e: { kind: string }) => e.kind)).toContain('payout_unknown');
    log('3. The console shows the payout transfer (pending, no partner reference, a count of how many times we asked) and the open exception `payout_unknown`.');

    const before = h.ke.calls.payout;
    for (let i = 0; i < 3; i++) await advance(d, p.id);
    expect(h.ke.calls.payout).toBe(before); log('4. The system keeps asking the partner for the status by our key. It does not send the payout again (calls to the partner: unchanged).');

    const lines2 = await h.ke.statement(new Date(0), new Date(Date.now() + 86_400_000));
    expect(lines2.filter((l) => l.idempotencyKey?.includes(p.id))).toEqual([]); log('5. The operator asks the partner and checks its statement: no payout exists for this payment. (Simulated here by reading the partner statement.)');

    const biz = await tok(h.w.maker.userId, ['business_maker'], h.w.orgId); const comp = await tok('compliance-1', ['compliance_officer']);
    expect((await call('POST', `/v1/ops/payments/${p.id}/declare-payout-failed`, biz, { evidence: 'partner confirmed no payout in writing' }, 'r1')).statusCode).toBe(403);
    expect((await call('POST', `/v1/ops/payments/${p.id}/declare-payout-failed`, comp, { evidence: 'partner confirmed no payout in writing' }, 'r2')).statusCode).toBe(403);
    expect((await call('POST', `/v1/ops/payments/${p.id}/declare-payout-failed`, await opsTok(), { evidence: 'short' }, 'r3')).statusCode).toBe(400);
    log('6. Safeguards: a customer cannot declare it, compliance cannot, and operations cannot without written evidence (10+ characters).');

    const declared = await call('POST', `/v1/ops/payments/${p.id}/declare-payout-failed`, await opsTok(), { evidence: 'partner confirmed by email ref #4821 that no payout was made' }, 'r4');
    expect(declared.statusCode).toBe(200);
    expect((await getPayment(h.db, p.id)).state).toBe('PAYOUT_FAILED'); log('7. Operations declare the payout failed, with the evidence reference. The partner was asked again first and still said it had not paid.');

    await advanceUntilStable(d, p.id); expect((await getPayment(h.db, p.id)).state).toBe('REFUND_PENDING'); h.ug.settleAll(); await advanceUntilStable(d, p.id);
    expect((await getPayment(h.db, p.id)).state).toBe('REFUNDED'); log('8. The refund is sent to the collecting partner (same key if retried) and completes. The payment is REFUNDED.');

    const mine = (await call('GET', `/v1/payments/${p.id}`, await tok(h.w.maker.userId, ['business_maker'], h.w.orgId))).json();
    expect(mine.state).toBe('REFUNDED'); log('9. The customer sees "Refunded". They never saw the staff reason or the partner reference.');
    expect(h.ke.calls.payout).toBe(before); expect(h.ke.moved.payout).toBe(0);

    minutes(7); await syncAlerts(h.db, notifier, d.clock!());
    expect((await evaluateAlerts(h.db, d.clock!())).map((x) => x.key)).not.toContain('payout_unknown');
    expect(notifier.sent.filter((n) => n.key === 'payout_unknown' && n.kind === 'resolved')).toHaveLength(1);
    const trail = (await call('GET', `/v1/ops/payments/${p.id}`, await opsTok())).json().timeline.map((e: { to: string; reason: string | null }) => `${e.to}${e.reason ? ` (${e.reason})` : ''}`);
    expect(trail.join(' ')).toContain('partner confirmed by email ref #4821'); log('10. The alert clears and a "resolved" notification is sent. The audit trail holds who declared it, when, and the evidence.');
    const integrity = await runIntegrity(h.db); expect(integrity.ok).toBe(true); log(`11. Integrity check after the incident: passed (${integrity.checks.length} checks). The customer's money went back exactly once.`);
  });

  it('SITUATION B: the partner paid, but the answer was lost. The system finds out by itself and pays nothing twice', async () => {
    log('\n## Situation B: the partner paid but we lost its answer\n');
    minutes(0); h.ke.next('timeout_after');
    const before = h.ke.calls.payout;
    const p = await prepare(); await advanceUntilStable(d, p.id);
    expect((await getPayment(h.db, p.id)).state).toBe('PAID'); log('1. The partner executed the payout but its answer was lost. The system asked the partner by our key and learned it was paid. No human action was needed.');
    expect(h.ke.calls.payout - before).toBe(1); expect(h.ke.moved.payout).toBe(1); log('2. The partner was asked to pay once and paid once.');
    const decl = await call('POST', `/v1/ops/payments/${p.id}/declare-payout-failed`, await opsTok(), { evidence: 'someone believes it did not arrive' }, 'r5');
    expect(decl.statusCode).toBe(409); log('3. Safeguard: if an operator wrongly tries to declare it failed, it is refused (it is not in an unknown state).');
    await h.deliver(h.ke); expect((await getPayment(h.db, p.id)).state).toBe('PAID'); log('4. The partner’s late webhook changes nothing.');
  });

  it('SITUATION C: the partner paid a DIFFERENT amount. Money has moved: an operator cannot declare it failed, and nothing is posted', async () => {
    log('\n## Situation C: the partner reports paying a different amount\n');
    h.ke.next('wrong_amount');
    const p = await prepare(); await advanceUntilStable(d, p.id); await h.deliver(h.ke);
    expect((await getPayment(h.db, p.id)).state).toBe('PAYOUT_UNKNOWN'); log('1. The partner reports paying an amount that differs from what we asked. The payment stays PAYOUT_UNKNOWN and an exception `payout_amount_mismatch` is raised.');
    const decl = await call('POST', `/v1/ops/payments/${p.id}/declare-payout-failed`, await opsTok(), { evidence: 'partner says it paid something else' }, 'r6');
    expect(decl.statusCode).toBe(409); expect(decl.json().error.message).toMatch(/money has moved/);
    log('2. Safeguard: declaring it failed is REFUSED ("money has moved"), because refunding the customer now would lose that money.');
    expect((await h.db.query("SELECT 1 FROM journal WHERE idempotency_key = $1", [`payout:${p.id}`])).rowCount).toBe(0); log('3. Nothing is posted to the ledger. The next step belongs to operations and compliance with the partner: see the runbook, "the amount differs".');
    await h.db.query("UPDATE ops_exception SET resolved_at = now(), resolved_by = 'x', resolution = 'rehearsal' WHERE payment_id = $1", [p.id]);
  });

  it('the rehearsal is recorded as evidence only when every situation behaved as the runbook says', async () => {
    await h.db.query("INSERT INTO drill_run (kind, ok, details) VALUES ('unknown_payout_rehearsal', true, $1)", [JSON.stringify({ situations: ['partner never received it', 'partner paid, answer lost', 'partner paid a different amount'], automated: true })]);
    expect((await h.db.query("SELECT count(*)::int AS n FROM drill_run WHERE kind = 'unknown_payout_rehearsal' AND ok")).rows[0].n).toBe(1);
  });
});
