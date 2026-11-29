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

// ====================================================================== stablecoin and liquidity-provider behaviours (M9)
// Added after M7 and M8, which were built on simulators only. A real provider that takes the stablecoin leg or bids in the auction must pass
// these too, because the fallback to bank and the award both depend on what it answers.
import type { LiquidityProvider, StablecoinRail } from '@mnada/adapters';

export interface StablecoinSubject {
  key: string; adapter: StablecoinRail & PayoutAdapter; token: string; debitCurrency: CurrencyCode; creditCurrency: CurrencyCode;
  driver: {
    settleAll(): Promise<void>;
    /** Makes the NEXT transfer sit accepted but not yet on the chain (cancellable). Without it, 'cancelled' cannot be proven. */
    holdNextBeforeBroadcast?(): void;
    /** Makes the NEXT transfer fail on the chain after it was accepted. */
    failNextOnChain?(): void;
  };
}
export interface LiquiditySubject {
  key: string; adapter: LiquidityProvider; debitCurrency: CurrencyCode; creditCurrency: CurrencyCode;
  driver: { settleAll(): Promise<void>; declineNextBid?(): void };
}

const stableReq = (id: string, s: StablecoinSubject, amount: Money): PayoutRequest => ({
  ...payoutReq(id, amount), purpose: 'netting_residual', rail: 'stablecoin', token: s.token, debitCurrency: s.debitCurrency,
  beneficiary: { name: 'Creditor Partner', country: 'KE', payoutMethod: 'bank', accountDetails: { account_number: 'SETTLE-1', adapter_key: 'peer' } },
});
type Check2<S> = { name: string; run: (s: S) => Promise<void>; needs?: string };
const range = () => [new Date(Date.now() - 3_600_000), new Date(Date.now() + 3_600_000)] as const;

export const STABLECOIN_CHECKS: Array<Check2<StablecoinSubject>> = [
  { name: 'lists stablecoin and its tokens in what it supports', run: async (s) => {
    const c = s.adapter.capabilities(); must(c.rails.includes('stablecoin') && (c.tokens ?? []).includes(s.token), 'capabilities must list the stablecoin rail and the token');
  } },
  { name: 'quotes the token price as exact decimal text, and refuses a token it does not support', run: async (s) => {
    const q = await s.adapter.quote(s.token);
    must(/^\d+(\.\d+)?$/.test(q.price), `the price "${q.price}" is not plain decimal text`); must(q.token === s.token && q.asOf instanceof Date, 'a quote names its token and time');
    let refused = false; try { await s.adapter.quote('NOT-A-TOKEN'); } catch { refused = true; }
    must(refused, 'a quote for an unsupported token must fail, not return a price');
  } },
  { name: 'rejects a transfer in a token it does not support', run: async (s) => {
    const key = uid('badtok'); const r = await s.adapter.instruct({ ...stableReq(key, s, money(1_000_000n, s.creditCurrency)), token: 'NOT-A-TOKEN' }, key);
    must(r.kind === 'rejected', 'a wrong token must be rejected, not accepted');
  } },
  { name: 'a stablecoin instruction is idempotent', run: async (s) => {
    const key = uid('sc'); const amt = money(2_000_000n, s.creditCurrency);
    const a = await s.adapter.instruct(stableReq(key, s, amt), key); const b = await s.adapter.instruct(stableReq(key, s, amt), key);
    must(a.kind === 'accepted' && b.kind === 'accepted' && a.externalRef === b.externalRef, 'a repeated stablecoin instruction created a second transfer');
    await s.driver.settleAll();
  } },
  { name: 'cancel on something it has never seen says not_found', run: async (s) => {
    must((await s.adapter.cancel(uid('never'))) === 'not_found', 'cancel of an unknown key must answer not_found');
  } },
  { name: 'cancel on a transfer that already paid says too_late, NEVER cancelled', run: async (s) => {
    const key = uid('paid'); const r = await s.adapter.instruct(stableReq(key, s, money(3_000_000n, s.creditCurrency)), key); must(r.kind === 'accepted', 'accepted');
    await s.driver.settleAll();
    must((await s.adapter.status({ idempotencyKey: key })).kind === 'succeeded', 'it should have paid');
    const c = await s.adapter.cancel(key);
    must(c === 'too_late', `cancel of a paid transfer answered "${c}": Mnada would send the money again by bank, paying twice`);
  } },
  { name: 'a transfer held before the chain can be cancelled, and then it never pays', needs: 'holdNextBeforeBroadcast', run: async (s) => {
    s.driver.holdNextBeforeBroadcast!();
    const key = uid('held'); const r = await s.adapter.instruct(stableReq(key, s, money(4_000_000n, s.creditCurrency)), key); must(r.kind === 'accepted', 'accepted');
    must((await s.adapter.cancel(key)) === 'cancelled', 'a transfer not yet on the chain must be cancellable');
    await s.driver.settleAll();
    const st = await s.adapter.status({ idempotencyKey: key }); must(st.kind === 'failed', `after a confirmed cancel the transfer must be failed, it is ${st.kind}`);
    const [from, to] = range(); must(!(await s.adapter.statement(from, to)).some((l) => l.idempotencyKey === key), 'a cancelled transfer appears on the statement as paid');
  } },
  { name: 'a chain failure is reported as failed, and nothing appears on the statement', needs: 'failNextOnChain', run: async (s) => {
    s.driver.failNextOnChain!();
    const key = uid('chainfail'); const r = await s.adapter.instruct(stableReq(key, s, money(5_000_000n, s.creditCurrency)), key); must(r.kind === 'accepted', 'accepted');
    await s.driver.settleAll();
    const st = await s.adapter.status({ idempotencyKey: key }); must(st.kind === 'failed', `a reverted chain transfer must report failed, it reports ${st.kind}`);
    const [from, to] = range(); must(!(await s.adapter.statement(from, to)).some((l) => l.idempotencyKey === key), 'a failed transfer appears on the statement as paid');
  } },
];

const bidReq = (s: LiquiditySubject, amount = 5_000_000n) => ({ auctionId: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, amount: money(amount, s.creditCurrency), debitCurrency: s.debitCurrency, deadline: new Date(Date.now() + 60_000) });
export const LIQUIDITY_CHECKS: Array<Check2<LiquiditySubject>> = [
  { name: 'a bid is a positive all-in debit in the currency asked for, valid for some time to come', run: async (s) => {
    const r = await s.adapter.requestBid(bidReq(s));
    must(r.kind === 'bid', `expected a bid, got ${r.kind}`); must(r.debit.currency === s.debitCurrency && r.debit.amount > 0n, 'a bid must be a positive amount in the requested debit currency');
    must(r.validUntil.getTime() > Date.now(), 'a bid must be valid beyond now'); must(r.providerRef.length > 0, 'a bid carries the provider\'s reference');
  } },
  { name: 'declining is an answer (no_bid), not an error', needs: 'declineNextBid', run: async (s) => {
    s.driver.declineNextBid!(); const r = await s.adapter.requestBid(bidReq(s)); must(r.kind === 'no_bid', 'a provider with no appetite must answer no_bid');
  } },
  { name: 'executes at exactly the debit it agreed: the debtor is debited that amount, to the minor unit, and the statement agrees', run: async (s) => {
    const key = uid('lp'); const credit = money(6_000_000n, s.creditCurrency); const agreed = money(1_234_567n, s.debitCurrency);
    const r = await s.adapter.instruct({ ...payoutReq(key, credit), purpose: 'netting_residual', rail: 'bank', debitCurrency: s.debitCurrency, agreedDebit: agreed, fundingPartner: 'debtor-partner',
      beneficiary: { name: 'Creditor Partner', country: 'KE', payoutMethod: 'bank', accountDetails: { account_number: 'SETTLE-1', adapter_key: 'peer' } } }, key);
    must(r.kind === 'accepted', 'accepted'); await s.driver.settleAll();
    const st = await s.adapter.status({ idempotencyKey: key });
    must(st.kind === 'succeeded' && st.amount.amount === credit.amount, 'the creditor must receive exactly what it is owed');
    must(!!st.debited && st.debited.amount === agreed.amount && st.debited.currency === agreed.currency, `the provider debited ${st.debited?.amount} instead of the agreed ${agreed.amount}`);
    const [from, to] = range(); const line = (await s.adapter.statement(from, to)).find((l) => l.idempotencyKey === key);
    must(!!line && line.amount.amount === agreed.amount, 'the statement must show the agreed debit');
  } },
];

async function runList<S>(name: string, subject: S, checks: Array<Check2<S>>, driverOf: (s: S) => object): Promise<ConformanceReport> {
  const results: CheckResult[] = [];
  for (const c of checks) {
    if (c.needs && !(c.needs in driverOf(subject))) { results.push({ name: c.name, ok: false, error: `the sandbox driver cannot ${c.needs}: this behaviour cannot be proven` }); continue; }
    try { await c.run(subject); results.push({ name: c.name, ok: true }); } catch (e) { results.push({ name: c.name, ok: false, error: e instanceof Error ? e.message : String(e) }); }
  }
  return { adapter: name, suiteVersion: CONFORMANCE_VERSION, ok: results.every((r) => r.ok), results };
}
export const runStablecoinConformance = (s: StablecoinSubject) => runList(s.key, s, STABLECOIN_CHECKS, (x) => x.driver);
export const runLiquidityConformance = (s: LiquiditySubject) => runList(s.key, s, LIQUIDITY_CHECKS, (x) => x.driver);
