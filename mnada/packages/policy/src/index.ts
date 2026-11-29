import { createHash } from 'node:crypto';
import type { Money } from '@mnada/shared';

/**
 * Corridor policy engine (plan §5, rules R2 and R3). One pure function, default-deny.
 * It is called at quote time and again immediately before any external instruction,
 * with a fresh snapshot each time (so an approval that expired in between blocks the payout).
 */
export type Rail = 'local_netting' | 'bank' | 'papss' | 'stablecoin';
export const RAILS: readonly Rail[] = ['local_netting', 'bank', 'papss', 'stablecoin'];
export const ALLOWED_RISK_TIERS: readonly string[] = ['low', 'medium', 'high'];

export interface PolicyInput {
  sourceCountry: string;
  destinationCountry: string;
  rail: Rail;
  amount: Money;
  organisationRiskTier: string;
  at: Date;
  /** Countries served by any linked leg or rebalancing of this payment (R2 covers them too). */
  linkedCountries?: readonly string[];
  /**
   * 'rebalancing' is Mnada moving a netting residual between partners, not a customer payment. R2 and R3 apply in full
   * (corridor enabled, licensed partners, every stablecoin condition); the customer-payment size limits and the
   * organisation risk tier do not, because there is no customer organisation.
   */
  purpose?: 'payment' | 'rebalancing';
}

export interface CorridorRule {
  sourceCountry: string;
  destinationCountry: string;
  sourceCurrency: string;
  destinationCurrency: string;
  enabled: boolean;
  minAmount: bigint;
  maxAmount: bigint;
  approvedStablecoinToken: string | null;
}
export interface ApprovalRecord {
  country: string;
  rail: Rail;
  reference: string;
  validFrom: Date;
  validTo: Date;
  enteredBy: string;
  confirmedBy: string | null;
  revokedAt: Date | null;
}
export interface PartnerRecord {
  country: string;
  type: string;
  licenceExpiry: Date; // licence is valid through this date (UTC), inclusive
  rails: readonly Rail[];
}
export interface PolicySnapshot {
  flags: Readonly<Record<string, boolean>>;
  corridors: readonly CorridorRule[];
  approvals: readonly ApprovalRecord[];
  partners: readonly PartnerRecord[];
}
export interface PolicyDecision { allowed: boolean; reasons: string[]; policyVersion: string }

export const ENGINE_VERSION = 'policy-1';

export function approvalIsCurrent(a: ApprovalRecord, country: string, rail: Rail, at: Date): boolean {
  return a.country === country && a.rail === rail
    && a.confirmedBy !== null && a.confirmedBy !== '' && a.confirmedBy !== a.enteredBy   // two-person confirmation
    && a.revokedAt === null
    && a.validFrom.getTime() <= at.getTime() && at.getTime() < a.validTo.getTime();
}

const endOfDay = (d: Date) => d.getTime() + 24 * 3600 * 1000;
export const licenceValid = (p: PartnerRecord, at: Date): boolean => at.getTime() < endOfDay(p.licenceExpiry);

function hasLicensedPartner(snapshot: PolicySnapshot, country: string, rail: Rail, at: Date): boolean {
  return snapshot.partners.some((p) => p.country === country && p.rails.includes(rail) && licenceValid(p, at)
    && (rail !== 'stablecoin' || p.type === 'licensed_vasp'));
}

export function policyVersion(snapshot: PolicySnapshot): string {
  const body = JSON.stringify(snapshot, (_k, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v));
  return `${ENGINE_VERSION}:${createHash('sha256').update(body).digest('hex').slice(0, 16)}`;
}

export function evaluate(input: PolicyInput, snapshot: PolicySnapshot): PolicyDecision {
  const reasons: string[] = [];
  const { sourceCountry: src, destinationCountry: dst, rail, at } = input;

  if (!RAILS.includes(rail)) reasons.push(`unknown rail ${String(rail)}`);
  if (src === dst) reasons.push('source and destination country are the same');
  const rebalancing = input.purpose === 'rebalancing';
  if (!rebalancing && !ALLOWED_RISK_TIERS.includes(input.organisationRiskTier)) reasons.push(`organisation risk tier "${input.organisationRiskTier}" is not permitted`);
  if (input.amount.amount <= 0n) reasons.push('amount must be positive');

  const corridor = snapshot.corridors.find((c) => c.sourceCountry === src && c.destinationCountry === dst);
  if (!corridor) reasons.push(`unknown corridor ${src}->${dst}`);
  else {
    if (!corridor.enabled) reasons.push(`corridor ${src}->${dst} is not enabled`);
    if (input.amount.currency !== corridor.sourceCurrency) reasons.push(`amount currency ${input.amount.currency} is not the corridor source currency ${corridor.sourceCurrency}`);
    else if (!rebalancing && input.amount.amount < corridor.minAmount) reasons.push('amount is below the corridor minimum');
    else if (!rebalancing && input.amount.amount > corridor.maxAmount) reasons.push('amount is above the corridor maximum');
  }

  if (RAILS.includes(rail)) {
    for (const country of [src, dst]) {
      if (!hasLicensedPartner(snapshot, country, rail, at)) reasons.push(`no licensed partner with an unexpired licence for ${rail} in ${country}`);
    }
  }

  if (rail === 'stablecoin') {
    if (snapshot.flags.stablecoin !== true) reasons.push('stablecoin feature flag is off');
    const served = new Set([src, dst, ...(input.linkedCountries ?? [])]);
    for (const country of served) {
      if (!snapshot.approvals.some((a) => approvalIsCurrent(a, country, 'stablecoin', at))) {
        reasons.push(`no current two-person-confirmed stablecoin approval for ${country}`);
      }
    }
    if (corridor && !corridor.approvedStablecoinToken) reasons.push(`no approved stablecoin token for corridor ${src}->${dst}`);
  }

  return { allowed: reasons.length === 0, reasons, policyVersion: policyVersion(snapshot) };
}
