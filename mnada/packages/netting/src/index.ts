/**
 * Netting maths (plan §6). Pure and exact: integers only, no rates applied here.
 *
 * A partner pair is ordered (A, B) with A's currency as the reference currency. Every PAID payment between them is
 * valued at the rates LOCKED on that payment, which is already baked into its source and destination amounts:
 *
 *   a_to_b payment (collected by A, paid out by B):  sourceNet in A's currency, destAmount in B's currency
 *   b_to_a payment (collected by B, paid out by A):  sourceNet in B's currency, destAmount in A's currency
 *
 *   grossAtoB = sum of sourceNet of a_to_b          (A holds this for B, in A's currency)
 *   grossBtoA = sum of destAmount of b_to_a         (A paid this out for B, in A's currency)
 *   offset    = min(grossAtoB, grossBtoA)           (needs no transfer: the pools replenish each other)
 *   residual  = |grossAtoB - grossBtoA|             (the part that must cross the border)
 *
 * The same payments leave a net position in each currency (what the FX position accounts hold). Closing those positions is
 * what a settlement journal does; any gap between the position and what actually moved is a tracked FX difference.
 */
export type Side = 'a_to_b' | 'b_to_a';

export interface FlowItem {
  id: string;
  side: Side;
  /** Net of fee, in the SOURCE currency of the payment. */
  sourceNet: bigint;
  /** What the destination partner paid out, in the DESTINATION currency. */
  destAmount: bigint;
}

export interface NettingResult {
  grossAtoB: bigint;
  grossBtoA: bigint;
  offset: bigint;
  residual: bigint;
  /** Offset as basis points of the larger side (0 when there is nothing to net). */
  offsetBps: bigint;
  /** Who needs funding: the partner that paid out more than it collected, or null when everything offsets. */
  creditor: 'A' | 'B' | null;
  /** Net position per currency, summing what the FX position accounts hold for these payments. */
  positionA: bigint;
  positionB: bigint;
  /** False when the two currency positions disagree about who is owed (rates drifted): a human must look. */
  consistent: boolean;
}

export function computeNetting(items: readonly FlowItem[]): NettingResult {
  let grossAtoB = 0n, grossBtoA = 0n, posA = 0n, posB = 0n;
  const seen = new Set<string>();
  for (const it of items) {
    if (seen.has(it.id)) throw new Error(`payment ${it.id} appears twice`);
    seen.add(it.id);
    if (it.sourceNet <= 0n || it.destAmount <= 0n) throw new Error(`payment ${it.id} has a non-positive amount`);
    if (it.side === 'a_to_b') { grossAtoB += it.sourceNet; posA -= it.sourceNet; posB += it.destAmount; }
    else { grossBtoA += it.destAmount; posA += it.destAmount; posB -= it.sourceNet; }
  }
  // posA = grossBtoA - grossAtoB. posB mirrors it in the other currency, with the opposite sign.
  const offset = grossAtoB < grossBtoA ? grossAtoB : grossBtoA;
  const larger = grossAtoB > grossBtoA ? grossAtoB : grossBtoA;
  const residual = larger - offset;
  const creditor: 'A' | 'B' | null = posA > 0n ? 'A' : posA < 0n ? 'B' : null;
  // A positive position means that partner is short and needs funds, so the other should be long (negative). A zero in one
  // currency with a small leftover in the other is fine (rates differ per payment); it closes to the FX difference account.
  // Both positions short (or both long) cannot be explained by rates: a human must look.
  const consistent = posA === 0n || posB === 0n || (posA > 0n) !== (posB > 0n);
  return {
    grossAtoB, grossBtoA, offset, residual,
    offsetBps: larger === 0n ? 0n : (offset * 10_000n) / larger,
    creditor, positionA: posA, positionB: posB, consistent,
  };
}

// ------------------------------------------------------------------ residual route choice
export interface RailCost { rail: string; bps: number; fixed: bigint }
export interface RouteChoice { rail: string; cost: bigint }

/**
 * The residual route is chosen by policy and cost (plan §6): only rails that policy ALLOWS and that the sending partner
 * SUPPORTS are candidates; the cheapest wins; ties go to the earlier entry in `preference`. Returns null if none qualify
 * (default-deny: no route means no transfer).
 */
export function chooseRail(amount: bigint, costs: readonly RailCost[], allowed: ReadonlySet<string>, supported: ReadonlySet<string>, preference: readonly string[] = ['bank', 'papss', 'stablecoin']): RouteChoice | null {
  let best: RouteChoice | null = null;
  for (const c of costs) {
    if (!allowed.has(c.rail) || !supported.has(c.rail)) continue;
    const cost = (amount * BigInt(c.bps) + 9_999n) / 10_000n + c.fixed; // percentage part rounds up
    const better = best === null || cost < best.cost
      || (cost === best.cost && preference.indexOf(c.rail) < preference.indexOf(best.rail));
    if (better) best = { rail: c.rail, cost };
  }
  return best;
}
