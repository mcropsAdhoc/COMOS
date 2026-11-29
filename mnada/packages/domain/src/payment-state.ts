/**
 * Payment state machine (plan §4). Only listed transitions are legal; everything else throws.
 * The same table is seeded into `payment_transition_rule` and a test keeps the two identical.
 */
export const PAYMENT_STATES = [
  'DRAFT', 'SUBMITTED', 'SCREENING', 'QUOTED', 'APPROVED', 'AWAITING_FUNDS', 'FUNDED', 'RESERVED',
  'PAYOUT_INSTRUCTED', 'PAID', 'RECONCILED',
  'ON_HOLD', 'REJECTED', 'EXPIRED', 'PAYOUT_UNKNOWN', 'PAYOUT_FAILED', 'REFUND_PENDING', 'REFUNDED',
] as const;
export type PaymentState = (typeof PAYMENT_STATES)[number];

/** States a compliance hold may be placed from, and (unless rejected/refunded) returned to. */
export const HOLDABLE: readonly PaymentState[] = [
  'SUBMITTED', 'SCREENING', 'QUOTED', 'APPROVED', 'AWAITING_FUNDS', 'FUNDED', 'RESERVED',
];
/** Held states where client money has already been received. */
export const FUNDED_HOLDS: readonly PaymentState[] = ['FUNDED', 'RESERVED'];

const happy: ReadonlyArray<[PaymentState, PaymentState]> = [
  ['DRAFT', 'SUBMITTED'], ['SUBMITTED', 'SCREENING'], ['SCREENING', 'QUOTED'], ['QUOTED', 'APPROVED'],
  ['APPROVED', 'AWAITING_FUNDS'], ['AWAITING_FUNDS', 'FUNDED'], ['FUNDED', 'RESERVED'],
  ['RESERVED', 'PAYOUT_INSTRUCTED'], ['PAYOUT_INSTRUCTED', 'PAID'], ['PAID', 'RECONCILED'],
];
const side: ReadonlyArray<[PaymentState, PaymentState]> = [
  ['SUBMITTED', 'REJECTED'], ['SCREENING', 'REJECTED'], ['QUOTED', 'REJECTED'], ['APPROVED', 'REJECTED'],
  // A quote that expires before funding needs a new quote and fresh approval (EXPIRED -> QUOTED -> APPROVED).
  ['QUOTED', 'EXPIRED'], ['APPROVED', 'EXPIRED'], ['AWAITING_FUNDS', 'EXPIRED'], ['EXPIRED', 'QUOTED'],
  ...HOLDABLE.map((s): [PaymentState, PaymentState] => [s, 'ON_HOLD']),
  ...HOLDABLE.map((s): [PaymentState, PaymentState] => ['ON_HOLD', s]),
  ['ON_HOLD', 'REJECTED'], ['ON_HOLD', 'REFUND_PENDING'],
  // Funds that arrive after the quote expired (scenario 2) are refunded, not silently kept or used.
  ['EXPIRED', 'REFUND_PENDING'],
  // PAYOUT_UNKNOWN is resolved by querying the partner, never by blind retry.
  ['PAYOUT_INSTRUCTED', 'PAYOUT_UNKNOWN'], ['PAYOUT_INSTRUCTED', 'PAYOUT_FAILED'],
  ['PAYOUT_UNKNOWN', 'PAID'], ['PAYOUT_UNKNOWN', 'PAYOUT_FAILED'],
  ['PAYOUT_FAILED', 'REFUND_PENDING'], ['REFUND_PENDING', 'REFUNDED'],
];

export const TRANSITIONS: ReadonlyArray<readonly [PaymentState, PaymentState]> = [...happy, ...side];

const graph = new Map<PaymentState, Set<PaymentState>>();
for (const s of PAYMENT_STATES) graph.set(s, new Set());
for (const [from, to] of TRANSITIONS) graph.get(from)!.add(to);

export const TERMINAL_STATES: readonly PaymentState[] = PAYMENT_STATES.filter((s) => graph.get(s)!.size === 0);

export class IllegalTransitionError extends Error {
  constructor(public readonly from: string, public readonly to: string, detail?: string) {
    super(`illegal payment transition ${from} -> ${to}${detail ? `: ${detail}` : ''}`);
    this.name = 'IllegalTransitionError';
  }
}

export function isPaymentState(v: unknown): v is PaymentState {
  return typeof v === 'string' && (PAYMENT_STATES as readonly string[]).includes(v);
}

export interface TransitionContext {
  /** State the payment was in before ON_HOLD. */
  heldFrom?: PaymentState | null;
  /**
   * Whether client money has been received, which is a fact separate from the FUNDED state: funds can arrive
   * in the wrong amount or after expiry. When omitted it is inferred from `heldFrom` (a hold from FUNDED/RESERVED).
   */
  fundsReceived?: boolean;
}

export function nextStates(from: PaymentState): readonly PaymentState[] {
  return [...graph.get(from)!];
}

export function canTransition(from: PaymentState, to: PaymentState, ctx: TransitionContext = {}): boolean {
  if (!graph.get(from)?.has(to)) return false;
  const heldFunded = ctx.heldFrom != null && FUNDED_HOLDS.includes(ctx.heldFrom);
  const received = ctx.fundsReceived ?? heldFunded;
  if (to === 'REFUND_PENDING' && from !== 'PAYOUT_FAILED') return received; // nothing to refund unless money was received
  if (from === 'ON_HOLD') {
    if (to === 'REJECTED') return !received; // received money must be refunded, not just rejected
    // A release returns to where the hold began, and only if funding was not left half-done.
    return to === ctx.heldFrom && (!received || heldFunded);
  }
  return true;
}

export function assertTransition(from: PaymentState, to: PaymentState, ctx: TransitionContext = {}): void {
  if (!canTransition(from, to, ctx)) throw new IllegalTransitionError(from, to);
}
