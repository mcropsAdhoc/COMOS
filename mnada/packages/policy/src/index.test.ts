import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { money } from '@mnada/shared';
import { type ApprovalRecord, evaluate, type PolicyInput, type PolicySnapshot, type Rail } from './index.js';

const T = new Date('2026-12-01T10:00:00Z');
const day = 24 * 3600 * 1000;
const approval = (country: string, over: Partial<ApprovalRecord> = {}): ApprovalRecord => ({
  country, rail: 'stablecoin', reference: 'REF', validFrom: new Date(T.getTime() - day), validTo: new Date(T.getTime() + day),
  enteredBy: 'alice', confirmedBy: 'bob', revokedAt: null, ...over,
});
const fullStablecoin = (): PolicySnapshot => ({
  flags: { stablecoin: true },
  corridors: [{ sourceCountry: 'UG', destinationCountry: 'KE', sourceCurrency: 'UGX', destinationCurrency: 'KES', enabled: true, minAmount: 1000n, maxAmount: 10n ** 12n, approvedStablecoinToken: 'TESTUSD' }],
  approvals: [approval('UG'), approval('KE')],
  partners: ['UG', 'KE'].map((c) => ({ country: c, type: 'licensed_vasp', licenceExpiry: new Date(T.getTime() + 30 * day), rails: ['stablecoin', 'bank', 'local_netting'] as Rail[] })),
});
const input = (over: Partial<PolicyInput> = {}): PolicyInput => ({
  sourceCountry: 'UG', destinationCountry: 'KE', rail: 'stablecoin', amount: money(5_000_000n, 'UGX'), organisationRiskTier: 'medium', at: T, ...over,
});

/** The seed position from plan §5: corridors exist, partners are simulated, no stablecoin approvals, flag off. */
const seed = (): PolicySnapshot => {
  const countries = [['UG', 'UGX'], ['KE', 'KES'], ['RW', 'RWF'], ['TZ', 'TZS']] as const;
  const corridors = countries.flatMap(([s, sc]) => countries.filter(([d]) => d !== s).map(([d, dc]) => ({
    sourceCountry: s, destinationCountry: d, sourceCurrency: sc, destinationCurrency: dc, enabled: true, minAmount: 1n, maxAmount: 10n ** 15n, approvedStablecoinToken: null })));
  return { flags: { stablecoin: false }, corridors, approvals: [],
    partners: countries.map(([c]) => ({ country: c, type: 'bank', licenceExpiry: new Date(T.getTime() + 365 * day), rails: ['local_netting', 'bank'] as Rail[] })) };
};

describe('seed data (plan §5)', () => {
  const pairs = [['UG', 'KE'], ['KE', 'UG'], ['KE', 'TZ'], ['KE', 'RW'], ['UG', 'RW'], ['TZ', 'UG']] as const;
  const curr: Record<string, 'UGX' | 'KES' | 'RWF' | 'TZS'> = { UG: 'UGX', KE: 'KES', RW: 'RWF', TZ: 'TZS' };
  it.each(pairs)('every stablecoin request %s->%s is blocked on seed data', (s, d) => {
    const r = evaluate(input({ sourceCountry: s, destinationCountry: d, amount: money(1000n, curr[s]!) }), seed());
    expect(r.allowed).toBe(false);
    expect(r.reasons.join(' ')).toMatch(/feature flag is off/);
  });
  it('local netting is allowed on seed data where a licensed partner exists at both ends', () => {
    expect(evaluate(input({ rail: 'local_netting' }), seed())).toMatchObject({ allowed: true, reasons: [] });
  });
});

describe('rebalancing (netting residuals) is under the same rules', () => {
  const big = money(10n ** 13n, 'UGX');
  it('ignores customer-payment size limits and risk tier, but nothing else', () => {
    expect(evaluate(input({ rail: 'bank', amount: big, purpose: 'rebalancing', organisationRiskTier: 'n/a' }), fullStablecoin()).allowed).toBe(true);
    expect(evaluate(input({ rail: 'bank', amount: big }), fullStablecoin()).allowed).toBe(false);          // as a payment it is over the limit
  });
  it('still default-denies unknown or disabled corridors and missing partners', () => {
    expect(evaluate(input({ rail: 'bank', purpose: 'rebalancing', destinationCountry: 'ET' }), fullStablecoin()).allowed).toBe(false);
    const s = fullStablecoin(); s.corridors[0]!.enabled = false;
    expect(evaluate(input({ rail: 'bank', purpose: 'rebalancing' }), s).allowed).toBe(false);
  });
  it('R2: a stablecoin rebalancing is blocked exactly like a stablecoin payment, however each condition is removed', () => {
    expect(evaluate(input({ purpose: 'rebalancing' }), fullStablecoin()).allowed).toBe(true);
    for (const mutate of [(s: PolicySnapshot) => { s.flags = { stablecoin: false }; }, (s: PolicySnapshot) => { s.approvals = []; },
      (s: PolicySnapshot) => { s.approvals[0] = approval('UG', { confirmedBy: 'alice' }); }, (s: PolicySnapshot) => { s.corridors[0]!.approvedStablecoinToken = null; }]) {
      const s = fullStablecoin(); mutate(s);
      expect(evaluate(input({ purpose: 'rebalancing' }), s).allowed).toBe(false);
    }
    expect(evaluate(input({ purpose: 'rebalancing' }), seed()).allowed).toBe(false);
  });
});

describe('default-deny (R3)', () => {
  it('allows only when every stablecoin condition holds', () => {
    expect(evaluate(input(), fullStablecoin())).toMatchObject({ allowed: true, reasons: [] });
  });
  it('blocks an unknown corridor, a disabled corridor and an empty snapshot', () => {
    expect(evaluate(input({ destinationCountry: 'ET' }), fullStablecoin()).reasons.join()).toMatch(/unknown corridor/);
    const s = fullStablecoin(); s.corridors[0]!.enabled = false;
    expect(evaluate(input({ rail: 'bank' }), s).reasons.join()).toMatch(/not enabled/);
    expect(evaluate(input({ rail: 'local_netting' }), { flags: {}, corridors: [], approvals: [], partners: [] }).allowed).toBe(false);
  });
  it('blocks wrong currency, amounts outside limits, same-country and unknown risk tiers', () => {
    const s = fullStablecoin();
    expect(evaluate(input({ amount: money(5000n, 'KES') }), s).allowed).toBe(false);
    expect(evaluate(input({ amount: money(999n, 'UGX') }), s).reasons.join()).toMatch(/minimum/);
    expect(evaluate(input({ amount: money(10n ** 12n + 1n, 'UGX') }), s).reasons.join()).toMatch(/maximum/);
    expect(evaluate(input({ destinationCountry: 'UG' }), s).allowed).toBe(false);
    for (const tier of ['prohibited', 'unknown', '']) expect(evaluate(input({ organisationRiskTier: tier }), s).allowed).toBe(false);
  });
  it('blocks a partner whose licence has expired, but not on its last day', () => {
    const s = fullStablecoin();
    s.partners[1]!.licenceExpiry = new Date('2026-12-01T00:00:00Z');
    expect(evaluate(input({ at: new Date('2026-12-01T23:59:00Z') }), s).allowed).toBe(true);
    expect(evaluate(input({ at: new Date('2026-12-02T00:00:00Z') }), s).reasons.join()).toMatch(/unexpired licence for stablecoin in KE/);
  });
  it('lists every failing reason, not just the first', () => {
    const r = evaluate(input({ destinationCountry: 'ET', organisationRiskTier: 'prohibited' }), seed());
    expect(r.reasons.length).toBeGreaterThanOrEqual(4);
  });
});

describe('stablecoin: removing any one condition blocks (R2)', () => {
  const mutations: Array<[string, (s: PolicySnapshot) => void, Partial<PolicyInput>?]> = [
    ['feature flag off', (s) => { s.flags = { stablecoin: false }; }],
    ['flag missing', (s) => { s.flags = {}; }],
    ['source approval missing', (s) => { s.approvals = s.approvals.filter((a) => a.country !== 'UG'); }],
    ['destination approval missing', (s) => { s.approvals = s.approvals.filter((a) => a.country !== 'KE'); }],
    ['approval unconfirmed', (s) => { s.approvals[0] = approval('UG', { confirmedBy: null }); }],
    ['approval confirmed by its own enterer', (s) => { s.approvals[1] = approval('KE', { confirmedBy: 'alice' }); }],
    ['approval confirmed by an empty name', (s) => { s.approvals[1] = approval('KE', { confirmedBy: '' }); }],
    ['approval revoked', (s) => { s.approvals[0] = approval('UG', { revokedAt: T }); }],
    ['approval expired', (s) => { s.approvals[1] = approval('KE', { validTo: T }); }],
    ['approval not yet valid', (s) => { s.approvals[1] = approval('KE', { validFrom: new Date(T.getTime() + 1) }); }],
    ['approval is for another rail', (s) => { s.approvals[0] = approval('UG', { rail: 'bank' }); }],
    ['token not approved', (s) => { s.corridors[0]!.approvedStablecoinToken = null; }],
    ['source partner not a licensed VASP', (s) => { s.partners[0]!.type = 'bank'; }],
    ['destination partner lacks the rail', (s) => { s.partners[1]!.rails = ['bank']; }],
    ['source licence expired', (s) => { s.partners[0]!.licenceExpiry = new Date(T.getTime() - 2 * day); }],
    ['corridor disabled', (s) => { s.corridors[0]!.enabled = false; }],
    ['linked leg serves a country without approval', () => {}, { linkedCountries: ['TZ'] }],
  ];
  it.each(mutations)('%s', (_name, mutate, over) => {
    const s = fullStablecoin(); mutate(s);
    expect(evaluate(input(over), s).allowed).toBe(false);
  });
  it('a linked leg or rebalancing is allowed once its country is approved too', () => {
    const s = fullStablecoin(); s.approvals.push(approval('TZ'));
    expect(evaluate(input({ linkedCountries: ['TZ'] }), s).allowed).toBe(true);
  });
  it('an approval that expires between quote and instruction blocks the instruction (scenario 7)', () => {
    const s = fullStablecoin(); s.approvals[0] = approval('UG', { validTo: new Date(T.getTime() + 60_000) });
    expect(evaluate(input({ at: T }), s).allowed).toBe(true);
    expect(evaluate(input({ at: new Date(T.getTime() + 60_000) }), s).allowed).toBe(false);
  });
});

describe('property: stablecoin is never allowed without two-person-confirmed approvals', () => {
  const countryArb = fc.constantFrom('UG', 'KE', 'RW', 'TZ');
  const person = fc.constantFrom('alice', 'bob', 'carol', null, '');
  const approvalArb = fc.record({
    country: countryArb, rail: fc.constantFrom<Rail>('stablecoin', 'bank', 'papss', 'local_netting'),
    reference: fc.constant('R'), validFrom: fc.integer({ min: -3, max: 3 }).map((d) => new Date(T.getTime() + d * day)),
    validTo: fc.integer({ min: -3, max: 3 }).map((d) => new Date(T.getTime() + d * day)),
    enteredBy: fc.constantFrom('alice', 'bob', 'carol'), confirmedBy: person,
    revokedAt: fc.option(fc.constant(T), { nil: null }),
  });
  const partnerArb = fc.record({
    country: countryArb, type: fc.constantFrom('bank', 'licensed_vasp'), licenceExpiry: fc.integer({ min: -5, max: 5 }).map((d) => new Date(T.getTime() + d * day)),
    rails: fc.subarray<Rail>(['local_netting', 'bank', 'papss', 'stablecoin']),
  });
  const snapArb = fc.record({
    flags: fc.record({ stablecoin: fc.boolean() }),
    corridors: fc.array(fc.record({
      sourceCountry: countryArb, destinationCountry: countryArb, sourceCurrency: fc.constant('UGX'), destinationCurrency: fc.constant('KES'),
      enabled: fc.boolean(), minAmount: fc.constant(1n), maxAmount: fc.constant(10n ** 15n), approvedStablecoinToken: fc.option(fc.constant('T'), { nil: null }),
    }), { maxLength: 6 }),
    approvals: fc.array(approvalArb, { maxLength: 8 }), partners: fc.array(partnerArb, { maxLength: 8 }),
  });

  it('allowed => flag on, token, and a valid two-person approval for every served country', () => {
    fc.assert(fc.property(snapArb, countryArb, countryArb, fc.array(countryArb, { maxLength: 2 }), (snap, src, dst, linked) => {
      const d = evaluate(input({ sourceCountry: src, destinationCountry: dst, linkedCountries: linked }), snap);
      if (!d.allowed) return;
      expect(snap.flags.stablecoin).toBe(true);
      for (const c of new Set([src, dst, ...linked])) {
        expect(snap.approvals.some((a) => a.country === c && a.rail === 'stablecoin' && a.confirmedBy && a.confirmedBy !== a.enteredBy
          && a.revokedAt === null && a.validFrom <= T && T < a.validTo)).toBe(true);
      }
    }), { numRuns: 500 });
  });
  it('with no approvals at all, nothing is ever allowed', () => {
    fc.assert(fc.property(snapArb, countryArb, countryArb, (snap, src, dst) => {
      expect(evaluate(input({ sourceCountry: src, destinationCountry: dst }), { ...snap, approvals: [] }).allowed).toBe(false);
    }), { numRuns: 300 });
  });
  it('is deterministic and reports a stable policy version', () => {
    const s = fullStablecoin();
    expect(evaluate(input(), s)).toEqual(evaluate(input(), s));
    const s2 = fullStablecoin(); s2.flags = { stablecoin: false };
    expect(evaluate(input(), s).policyVersion).not.toBe(evaluate(input(), s2).policyVersion);
  });
});
