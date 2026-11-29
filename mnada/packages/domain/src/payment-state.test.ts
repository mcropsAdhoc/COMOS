import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  assertTransition, canTransition, IllegalTransitionError, nextStates, PAYMENT_STATES, TERMINAL_STATES,
  TRANSITIONS, type PaymentState,
} from './index.js';

const states = fc.constantFrom(...PAYMENT_STATES);

describe('payment state machine', () => {
  it('walks the happy path to RECONCILED', () => {
    const path: PaymentState[] = ['DRAFT', 'SUBMITTED', 'SCREENING', 'QUOTED', 'APPROVED', 'AWAITING_FUNDS', 'FUNDED', 'RESERVED', 'PAYOUT_INSTRUCTED', 'PAID', 'RECONCILED'];
    for (let i = 0; i < path.length - 1; i++) assertTransition(path[i]!, path[i + 1]!);
  });

  it('terminal states are exactly RECONCILED, REJECTED and REFUNDED', () => {
    expect([...TERMINAL_STATES].sort()).toEqual(['RECONCILED', 'REFUNDED', 'REJECTED']);
  });

  it('every state is reachable from DRAFT', () => {
    const seen = new Set<PaymentState>(['DRAFT']);
    const queue: PaymentState[] = ['DRAFT'];
    while (queue.length) for (const n of nextStates(queue.shift()!)) if (!seen.has(n)) { seen.add(n); queue.push(n); }
    expect([...seen].sort()).toEqual([...PAYMENT_STATES].sort());
  });

  it('never skips funding or reservation on the way to a payout (R4)', () => {
    for (const s of PAYMENT_STATES) {
      if (s !== 'RESERVED' && s !== 'ON_HOLD') expect(canTransition(s, 'PAYOUT_INSTRUCTED')).toBe(false);
    }
    expect(canTransition('ON_HOLD', 'PAYOUT_INSTRUCTED', { heldFrom: 'RESERVED' })).toBe(false);
    expect(canTransition('APPROVED', 'FUNDED')).toBe(false);
    expect(canTransition('FUNDED', 'PAYOUT_INSTRUCTED')).toBe(false);
  });

  it('a quote that expires needs a new quote and fresh approval', () => {
    expect(canTransition('AWAITING_FUNDS', 'EXPIRED')).toBe(true);
    expect(canTransition('EXPIRED', 'QUOTED')).toBe(true);
    expect(canTransition('EXPIRED', 'APPROVED')).toBe(false);
    expect(canTransition('EXPIRED', 'AWAITING_FUNDS')).toBe(false);
  });

  it('funds received are a separate fact: wrong-amount and late funds are refunded, never released or rejected', () => {
    // late funds after expiry
    expect(canTransition('EXPIRED', 'REFUND_PENDING', { fundsReceived: true })).toBe(true);
    expect(canTransition('EXPIRED', 'REFUND_PENDING', { fundsReceived: false })).toBe(false);
    // wrong amount while awaiting funds: held, then only a refund is possible
    expect(canTransition('ON_HOLD', 'REFUND_PENDING', { heldFrom: 'AWAITING_FUNDS', fundsReceived: true })).toBe(true);
    expect(canTransition('ON_HOLD', 'AWAITING_FUNDS', { heldFrom: 'AWAITING_FUNDS', fundsReceived: true })).toBe(false);
    expect(canTransition('ON_HOLD', 'REJECTED', { heldFrom: 'AWAITING_FUNDS', fundsReceived: true })).toBe(false);
    // a payout failure always has funds to return
    expect(canTransition('PAYOUT_FAILED', 'REFUND_PENDING')).toBe(true);
  });

  it('PAYOUT_UNKNOWN resolves only to PAID or PAYOUT_FAILED, never back to instructed', () => {
    expect([...nextStates('PAYOUT_UNKNOWN')].sort()).toEqual(['PAID', 'PAYOUT_FAILED']);
    expect(canTransition('PAYOUT_UNKNOWN', 'PAYOUT_INSTRUCTED')).toBe(false);
  });

  it('a hold returns only to where it began; funded holds refund rather than reject', () => {
    expect(canTransition('ON_HOLD', 'SCREENING', { heldFrom: 'SCREENING' })).toBe(true);
    expect(canTransition('ON_HOLD', 'APPROVED', { heldFrom: 'SCREENING' })).toBe(false);
    expect(canTransition('ON_HOLD', 'REJECTED', { heldFrom: 'QUOTED' })).toBe(true);
    expect(canTransition('ON_HOLD', 'REJECTED', { heldFrom: 'FUNDED' })).toBe(false);
    expect(canTransition('ON_HOLD', 'REFUND_PENDING', { heldFrom: 'FUNDED' })).toBe(true);
    expect(canTransition('ON_HOLD', 'REFUND_PENDING', { heldFrom: 'QUOTED' })).toBe(false);
    expect(canTransition('PAYOUT_INSTRUCTED', 'ON_HOLD')).toBe(false); // too late to hold: instruction is out
  });

  it('property: canTransition accepts exactly the listed pairs (plus hold rules)', () => {
    const listed = new Set(TRANSITIONS.map(([a, b]) => `${a}>${b}`));
    fc.assert(
      fc.property(states, states, (a, b) => {
        if (!listed.has(`${a}>${b}`)) expect(canTransition(a, b, { heldFrom: 'QUOTED' })).toBe(false);
      }),
    );
  });

  it('property: any random walk through legal moves stays legal and terminal states stop', () => {
    fc.assert(
      fc.property(fc.array(fc.nat(), { maxLength: 40 }), (picks) => {
        let state: PaymentState = 'DRAFT';
        let heldFrom: PaymentState | null = null;
        for (const p of picks) {
          const options = nextStates(state).filter((n) => canTransition(state, n, { heldFrom }));
          if (options.length === 0) { expect(TERMINAL_STATES).toContain(state); return; }
          const to = options[p % options.length]!;
          assertTransition(state, to, { heldFrom });
          heldFrom = to === 'ON_HOLD' ? state : null;
          state = to;
        }
      }),
    );
  });

  it('assertTransition throws IllegalTransitionError', () => {
    expect(() => assertTransition('DRAFT', 'PAID')).toThrow(IllegalTransitionError);
    expect(() => assertTransition('RECONCILED', 'DRAFT')).toThrow(/illegal payment transition/);
  });
});
