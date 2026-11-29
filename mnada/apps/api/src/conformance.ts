import type { CollectionAdapter, PayoutAdapter, PayoutRequest } from '@mnada/adapters';
import { type CurrencyCode, type Money, money } from '@mnada/shared';

/**
 * The contract every partner adapter must meet before it may move money. It is written against the interface, not against any partner:
 * a real adapter supplies a driver that operates the partner's SANDBOX (the things only the partner can do: a buyer paying, a payout
 * completing, a lost response), and the same checks run against it. A partner whose sandbox cannot do something a check needs is a
 * partner that cannot be safely integrated, and the check says so.
 */
export const CONFORMANCE_VERSION = '1';

export interface ConformanceSubject {
  key: string;
  adapter: PayoutAdapter & CollectionAdapter;
  /** A currency the partner supports, ideally one with no minor units (UGX) so exactness is visible. */
  currency: CurrencyCode;
  driver: {
    buyerPays(collectionRef: string, amount: Money): Promise<void>;
    settleAll(): Promise<void>;
    webhooks(): Promise<Array<{ headers: Record<string, string>; body: Uint8Array }>>;
    forgeWebhook(): { headers: Record<string, string>; body: Uint8Array };
    /** Optional: make the NEXT instruction time out, either before the partner saw it or after it acted. A sandbox without this cannot prove the most important behaviour. */
    loseNextResponse?(when: 'before' | 'after'): void;
  };
}
export interface CheckResult { name: string; ok: boolean; error?: string }
export interface ConformanceReport { adapter: string; suiteVersion: string; ok: boolean; results: CheckResult[] }

class Failed extends Error {}
function must(cond: unknown, msg: string): asserts cond { if (!cond) throw new Failed(msg); }
let n = 0; const uid = (p: string) => `conf-${p}-${Date.now()}-${++n}`;

const payoutReq = (id: string, amount: Money): PayoutRequest => ({
  paymentId: id, amount, reference: `REF-${id.slice(-8)}`,
  originator: { name: 'Conformance Sender Ltd', country: 'UG', registrationNumber: 'CONF-1' },
  beneficiary: { name: 'Conformance Recipient Ltd', country: 'KE', payoutMethod: 'bank', accountDetails: { account_number: 'CONF-0001', bank_name: 'Sandbox Bank' } },
});

type Check = { name: string; run: (s: ConformanceSubject) => Promise<void>; needs?: keyof ConformanceSubject['driver'] };

export const CHECKS: Check[] = [
  { name: 'declares what it supports, and that a payout can be looked up by our idempotency key', run: async (s) => {
    const c = s.adapter.capabilities();
    must(c.rails.length > 0 && c.currencies.length > 0, 'capabilities must list rails and currencies');
    must(c.currencies.includes(s.currency), 'the test currency must be one the partner declares');
    must(c.statusByIdempotencyKey === true, 'a partner that cannot be asked "did you do this?" by our key cannot be used for payouts: a timeout could never be resolved safely');
  } },
  { name: 'asking about something never sent answers not_found, and does not throw', run: async (s) => {
    const r = await s.adapter.status({ idempotencyKey: uid('never-sent') });
    must(r.kind === 'not_found', `expected not_found, got ${r.kind}`);
  } },
  { name: 'a collection instruction is idempotent: the same key gives the same reference', run: async (s) => {
    const key = uid('coll'); const req = { paymentId: key, amount: money(1_000_000n, s.currency), reference: 'REF-C', payer: { name: 'Payer Ltd', country: 'UG', registrationNumber: 'P-1' } };
    const a = await s.adapter.createCollection(req, key); const b = await s.adapter.createCollection(req, key);
    must(a.kind === 'accepted' && b.kind === 'accepted', 'both calls should be accepted');
    must(a.externalRef === b.externalRef, 'a repeated collection instruction created a second collection');
  } },
  { name: 'a payout instruction is idempotent: the same key gives the same reference and moves money once', run: async (s) => {
    const key = uid('pay'); const amt = money(2_500_000n, s.currency);
    const a = await s.adapter.instruct(payoutReq(key, amt), key); const b = await s.adapter.instruct(payoutReq(key, amt), key); const c = await s.adapter.instruct(payoutReq(key, amt), key);
    must(a.kind === 'accepted' && b.kind === 'accepted' && c.kind === 'accepted', 'repeats should be accepted');
    must(a.externalRef === b.externalRef && b.externalRef === c.externalRef, 'repeating an instruction produced more than one payout reference');
    await s.driver.settleAll();
    const lines = (await s.adapter.statement(new Date(Date.now() - 3_600_000), new Date(Date.now() + 3_600_000))).filter((l) => l.externalRef === a.externalRef);
    must(lines.length === 1, `the statement should show the payout once, shows it ${lines.length} times`);
  } },
  { name: 'a settled payout reports the exact amount, in the exact currency, and the statement agrees to the minor unit', run: async (s) => {
    const key = uid('exact'); const amt = money(7_654_321n, s.currency);
    const r = await s.adapter.instruct(payoutReq(key, amt), key); must(r.kind === 'accepted', 'accepted');
    await s.driver.settleAll();
    const st = await s.adapter.status({ idempotencyKey: key, externalRef: r.externalRef });
    must(st.kind === 'succeeded', `expected succeeded, got ${st.kind}`);
    must(st.amount.currency === amt.currency && st.amount.amount === amt.amount, `status reports ${st.amount.amount} ${st.amount.currency}, we sent ${amt.amount} ${amt.currency}`);
    const line = (await s.adapter.statement(new Date(Date.now() - 3_600_000), new Date(Date.now() + 3_600_000))).find((l) => l.externalRef === r.externalRef);
    must(!!line && line.direction === 'out', 'the statement must show the payout as an outgoing line');
    must(line.amount.amount === amt.amount && line.amount.currency === amt.currency, `the statement shows ${line.amount.amount}, the status shows ${amt.amount}: they must agree exactly`);
  } },
  { name: 'amounts larger than a floating point number can hold survive intact', run: async (s) => {
    const key = uid('big'); const amt = money(9_007_199_254_740_993n, s.currency);   // 2^53 + 1
    const r = await s.adapter.instruct(payoutReq(key, amt), key); must(r.kind === 'accepted', 'accepted');
    await s.driver.settleAll();
    const st = await s.adapter.status({ idempotencyKey: key });
    must(st.kind === 'succeeded' && st.amount.amount === amt.amount, 'a large amount was rounded: the partner path uses floating point somewhere');
  } },
  { name: 'a refund is idempotent', run: async (s) => {
    const ck = uid('refcoll'); const coll = await s.adapter.createCollection({ paymentId: ck, amount: money(3_000_000n, s.currency), reference: 'R', payer: { name: 'P', country: 'UG', registrationNumber: '1' } }, ck);
    must(coll.kind === 'accepted', 'collection accepted'); await s.driver.buyerPays(coll.externalRef, money(3_000_000n, s.currency));
    const key = uid('refund'); const req = { paymentId: key, amount: money(3_000_000n, s.currency), collectionRef: coll.externalRef, reference: 'RF' };
    const a = await s.adapter.refund(req, key); const b = await s.adapter.refund(req, key);
    must(a.kind === 'accepted' && b.kind === 'accepted' && a.externalRef === b.externalRef, 'a repeated refund created a second refund');
  } },
  { name: 'a genuine webhook verifies; a forged signature and a tampered body are refused', run: async (s) => {
    const key = uid('hook'); const r = await s.adapter.instruct(payoutReq(key, money(1_100_000n, s.currency)), key); must(r.kind === 'accepted', 'accepted');
    await s.driver.settleAll();
    const hooks = await s.driver.webhooks(); must(hooks.length > 0, 'the partner sent no webhook after a payout settled');
    const good = hooks[0]!; const ev = s.adapter.verifyWebhook(good.headers, good.body);
    must(typeof ev.eventId === 'string' && ev.eventId.length > 0, 'a webhook must carry a stable event id (duplicates are recognised by it)');
    let refused = 0;
    const attempt = (h: Record<string, string>, b: Uint8Array) => { try { s.adapter.verifyWebhook(h, b); } catch { refused++; } };
    const forged = s.driver.forgeWebhook(); attempt(forged.headers, forged.body);
    const tampered = new Uint8Array(good.body); const mid = tampered.length >> 1; tampered[mid] = (tampered[mid]! + 1) % 256; attempt(good.headers, tampered);
    attempt({}, good.body);
    must(refused === 3, `${3 - refused} of 3 bad webhooks were ACCEPTED: anyone could tell us a payment succeeded`);
  } },
  { name: 'the same webhook delivered twice carries the same event id', needs: 'webhooks', run: async (s) => {
    const key = uid('dup'); await s.adapter.instruct(payoutReq(key, money(1_200_000n, s.currency)), key); await s.driver.settleAll();
    const hooks = await s.driver.webhooks(); must(hooks.length > 0, 'no webhook');
    const a = s.adapter.verifyWebhook(hooks[0]!.headers, hooks[0]!.body); const b = s.adapter.verifyWebhook(hooks[0]!.headers, hooks[0]!.body);
    must(a.eventId === b.eventId, 'the event id changes between deliveries of the same webhook');
  } },
  { name: 'a lost answer AFTER the partner acted: asking by our key finds the payout, and sending again does not pay twice', needs: 'loseNextResponse', run: async (s) => {
    const key = uid('after'); const amt = money(1_300_000n, s.currency);
    s.driver.loseNextResponse!('after');
    let threw = false; try { await s.adapter.instruct(payoutReq(key, amt), key); } catch { threw = true; }
    must(threw, 'the test could not make the response get lost (the sandbox hook did nothing)');
    await s.driver.settleAll();
    const st = await s.adapter.status({ idempotencyKey: key }); must(st.kind === 'succeeded' || st.kind === 'pending', `the partner acted, but asking by our key says ${st.kind}`);
    const again = await s.adapter.instruct(payoutReq(key, amt), key); must(again.kind === 'accepted', 'a repeat with the same key should be accepted');
    const lines = (await s.adapter.statement(new Date(Date.now() - 3_600_000), new Date(Date.now() + 3_600_000))).filter((l) => l.idempotencyKey === key);
    must(lines.length <= 1, `paid ${lines.length} times`);
  } },
  { name: 'a lost answer BEFORE the partner acted: asking by our key says not_found', needs: 'loseNextResponse', run: async (s) => {
    const key = uid('before'); s.driver.loseNextResponse!('before');
    let threw = false; try { await s.adapter.instruct(payoutReq(key, money(1_400_000n, s.currency)), key); } catch { threw = true; }
    must(threw, 'the test could not make the request get lost');
    const st = await s.adapter.status({ idempotencyKey: key }); must(st.kind === 'not_found', `the partner never saw it, but asking by our key says ${st.kind}`);
  } },
];

/** Runs every check. A check that needs a sandbox ability the driver lacks FAILS: an adapter we cannot test against these behaviours is not safe to use. */
export async function runConformance(s: ConformanceSubject): Promise<ConformanceReport> {
  const results: CheckResult[] = [];
  for (const c of CHECKS) {
    if (c.needs && !s.driver[c.needs]) { results.push({ name: c.name, ok: false, error: `the sandbox driver cannot ${c.needs}: this behaviour cannot be proven` }); continue; }
    try { await c.run(s); results.push({ name: c.name, ok: true }); }
    catch (e) { results.push({ name: c.name, ok: false, error: e instanceof Error ? e.message : String(e) }); }
  }
  return { adapter: s.key, suiteVersion: CONFORMANCE_VERSION, ok: results.every((r) => r.ok), results };
}

/** Keeps the result. A passing record is evidence for one adapter at one suite version; it never says a real partner exists. */
export async function recordConformance(db: { query: (sql: string, p: unknown[]) => Promise<unknown> }, r: ConformanceReport): Promise<void> {
  await db.query('INSERT INTO adapter_conformance (adapter_key, suite_version, ok, details) VALUES ($1,$2,$3,$4)', [r.adapter, r.suiteVersion, r.ok, JSON.stringify({ results: r.results })]);
}
