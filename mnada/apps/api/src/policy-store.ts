import type { ApprovalRecord, CorridorRule, PartnerRecord, PolicySnapshot, Rail } from '@mnada/policy';
import type { Queryable } from './db.js';

/** Reads a fresh policy snapshot. Call it again right before every external instruction. */
export async function loadSnapshot(q: Queryable): Promise<PolicySnapshot> {
  // Sequential on purpose: a single pg client must not run queries concurrently.
  const flags = await q.query<{ name: string; enabled: boolean }>('SELECT name, enabled FROM feature_flag');
  const corridors = await q.query<{ source_country: string; destination_country: string; source_currency: string; destination_currency: string; enabled: boolean; min_amount: string; max_amount: string; approved_stablecoin_token: string | null }>('SELECT * FROM corridor');
  const approvals = await q.query<{ country: string; rail: Rail; reference: string; valid_from: Date; valid_to: Date; entered_by: string; confirmed_by: string | null; revoked_at: Date | null }>('SELECT country, rail, reference, valid_from, valid_to, entered_by, confirmed_by, revoked_at FROM approval');
  const partners = await q.query<{ country: string; type: string; licence_expiry: Date | string; rails: Rail[] }>("SELECT * FROM partner WHERE type <> 'liquidity_provider'");
  return {
    flags: Object.fromEntries(flags.rows.map((f) => [f.name, f.enabled])),
    corridors: corridors.rows.map((c): CorridorRule => ({
      sourceCountry: c.source_country, destinationCountry: c.destination_country, sourceCurrency: c.source_currency.trim(),
      destinationCurrency: c.destination_currency.trim(), enabled: c.enabled, minAmount: BigInt(c.min_amount), maxAmount: BigInt(c.max_amount),
      approvedStablecoinToken: c.approved_stablecoin_token,
    })),
    approvals: approvals.rows.map((a): ApprovalRecord => ({
      country: a.country, rail: a.rail, reference: a.reference, validFrom: a.valid_from, validTo: a.valid_to,
      enteredBy: a.entered_by, confirmedBy: a.confirmed_by, revokedAt: a.revoked_at,
    })),
    partners: partners.rows.map((p): PartnerRecord => ({
      country: p.country, type: p.type,
      licenceExpiry: p.licence_expiry instanceof Date ? new Date(Date.UTC(p.licence_expiry.getFullYear(), p.licence_expiry.getMonth(), p.licence_expiry.getDate())) : new Date(`${p.licence_expiry}T00:00:00Z`),
      rails: p.rails,
    })),
  };
}
