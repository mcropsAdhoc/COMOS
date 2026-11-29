import { randomUUID } from 'node:crypto';
import type { Metadata } from 'next';
import { Forbidden, allowed } from '@/components/guard';
import { Button } from '@/components/forms';
import { Shell } from '@/components/shell';
import { Card, Field, Flash, first } from '@/components/ui';
import { api } from '@/lib/api';
import { COUNTRIES, when } from '@/lib/format';
import { requireSession } from '@/lib/session';
import { confirmAction, enterApprovalAction, enterEvidenceAction, enterFeeAction, enterPartnerAccountAction, enterProviderApprovalAction, enterStablecoinSettingAction } from '../actions';

export const metadata: Metadata = { title: 'Administration' };
const CCY = ['UGX', 'KES', 'RWF', 'TZS'];
const EVIDENCE: Array<[string, string]> = [['legal_opinion', 'Legal opinion'], ['partner_agreement', 'Partner agreement'], ['signoff_legal', 'Go-live sign-off: legal'], ['signoff_compliance', 'Go-live sign-off: compliance'], ['signoff_technical', 'Go-live sign-off: technical'], ['pentest_report', 'Penetration test report'], ['data_location_decision', 'Data location decision'], ['screening_provider_decision', 'Screening provider decision'], ['incident_contacts', 'Incident contacts']];
interface Pending { approvals: Array<{ id: string; country: string; rail: string; reference: string; valid_from: string; valid_to: string; entered_by: string }>; fees: Array<{ id: string; source_country: string | null; destination_country: string | null; bps: number; valid_from: string; entered_by: string }>; partnerAccounts: Array<{ id: string; adapter_key: string; currency: string; entered_by: string }>;
  stablecoinSettings: Array<{ id: string; max_depeg_bps: number; confirm_seconds: number; valid_from: string; reason: string; entered_by: string }>; providerApprovals: Array<{ id: string; adapter_key: string; debtor_currency: string; creditor_currency: string; valid_from: string; valid_to: string; entered_by: string }>;
  evidence: Array<{ id: string; kind: string; scope: string | null; reference: string; signer: string; entered_by: string }>; attemptClosures: Array<{ id: string; batch_id: string; evidence: string; entered_by: string }> }

export default async function Admin({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const q = await searchParams; const s = await requireSession('/console/admin');
  if (!allowed(s, 'administrator')) return <Forbidden session={s} />;
  const p = await api<Pending>('/v1/admin/pending', { next: '/console/admin' });
  const countries = Object.entries(COUNTRIES).map(([c, n]) => <option key={c} value={c}>{n}</option>);
  const mine = (by: string) => by === s.userId;
  const Row = ({ kind, id, by, children }: { kind: string; id: string; by: string; children: React.ReactNode }) => (
    <li style={{ margin: '.5rem 0' }}>{children} <span className="muted">entered by {by}</span>
      {mine(by) ? <span className="hint"> You entered this, so a different administrator must confirm it.</span> : <Button action={confirmAction} fields={{ kind, id }} label="Confirm" />}</li>);
  return (
    <Shell session={s} current="/console/admin">
      <h1>Administration</h1>
      <Flash msg={first(q.msg)} err={first(q.err)} />
      <p className="hint">Regulator approvals, fees and partner accounts change only when one administrator enters and a different one confirms.</p>
      <Card title="Waiting for a second administrator">
        <ul>
          {p.approvals.map((a) => <Row key={a.id} kind="approval" id={a.id} by={a.entered_by}>Approval: {a.country} {a.rail} ref {a.reference}, {when(a.valid_from)} to {when(a.valid_to)}</Row>)}
          {p.fees.map((f) => <Row key={f.id} kind="fee" id={f.id} by={f.entered_by}>Fee: {f.bps} bps {f.source_country ? `${f.source_country}→${f.destination_country}` : 'every corridor'} from {when(f.valid_from)}</Row>)}
          {p.partnerAccounts.map((a) => <Row key={a.id} kind="account" id={a.id} by={a.entered_by}>Partner account: {a.adapter_key} {a.currency}</Row>)}
          {p.stablecoinSettings.map((x) => <Row key={x.id} kind="setting" id={x.id} by={x.entered_by}>Stablecoin limits: {x.max_depeg_bps} bps from the peg, {x.confirm_seconds} seconds, from {when(x.valid_from)}. “{x.reason}”</Row>)}
          {p.providerApprovals.map((x) => <Row key={x.id} kind="provider" id={x.id} by={x.entered_by}>Liquidity provider {x.adapter_key}: {x.debtor_currency} to {x.creditor_currency}, {when(x.valid_from)} to {when(x.valid_to)}</Row>)}
          {p.evidence.map((x) => <Row key={x.id} kind="evidence" id={x.id} by={x.entered_by}>Go-live evidence: {x.kind}{x.scope ? ` (${x.scope})` : ''}, signed by {x.signer}, kept at {x.reference}</Row>)}
          {p.attemptClosures.map((x) => <Row key={x.id} kind="closure" id={x.id} by={x.entered_by}>Close a stuck stablecoin transfer (batch {x.batch_id.slice(0, 8)}): “{x.evidence}”. The provider is asked again when you confirm, and the request is refused if it reports the transfer as paid.</Row>)}
        </ul>
        {p.approvals.length + p.fees.length + p.partnerAccounts.length + p.stablecoinSettings.length + p.providerApprovals.length + p.evidence.length + p.attemptClosures.length === 0 ? <p className="muted">Nothing is waiting.</p> : null}
      </Card>
      <form className="card" action={enterApprovalAction}>
        <h2 style={{ marginTop: 0 }}>Enter a regulator approval</h2>
        <input type="hidden" name="idem" value={randomUUID()} />
        <Field id="a-country" label="Country"><select id="a-country" name="country">{countries}</select></Field>
        <Field id="a-rail" label="Rail"><select id="a-rail" name="rail">{['stablecoin', 'papss', 'bank', 'local_netting'].map((r) => <option key={r}>{r}</option>)}</select></Field>
        <Field id="a-ref" label="Regulator reference"><input id="a-ref" name="reference" required autoComplete="off" /></Field>
        <Field id="a-ev" label="Evidence file (storage key)"><input id="a-ev" name="evidenceFile" required autoComplete="off" /></Field>
        <Field id="a-from" label="Valid from"><input id="a-from" name="validFrom" type="date" required /></Field>
        <Field id="a-to" label="Valid until"><input id="a-to" name="validTo" type="date" required /></Field>
        <p><button type="submit">Enter approval</button></p>
      </form>
      <form className="card" action={enterFeeAction}>
        <h2 style={{ marginTop: 0 }}>Enter a fee</h2>
        <input type="hidden" name="idem" value={randomUUID()} />
        <Field id="f-bps" label="Fee in basis points" hint="35 means 0.35%."><input id="f-bps" name="bps" inputMode="numeric" required /></Field>
        <Field id="f-from" label="Applies from"><input id="f-from" name="validFrom" type="date" required /></Field>
        <Field id="f-src" label="Only this corridor: from (optional)"><select id="f-src" name="sourceCountry"><option value="">Every corridor</option>{countries}</select></Field>
        <Field id="f-dst" label="Only this corridor: to"><select id="f-dst" name="destinationCountry"><option value="">Every corridor</option>{countries}</select></Field>
        <p><button type="submit">Enter fee</button></p>
      </form>
      <form className="card" action={enterPartnerAccountAction}>
        <h2 style={{ marginTop: 0 }}>Enter a partner settlement account</h2>
        <input type="hidden" name="idem" value={randomUUID()} />
        <Field id="p-key" label="Partner key"><input id="p-key" name="adapterKey" required pattern="[a-z0-9-]+" autoComplete="off" /></Field>
        <Field id="p-ccy" label="Currency"><select id="p-ccy" name="currency">{['UGX', 'KES', 'RWF', 'TZS'].map((c) => <option key={c}>{c}</option>)}</select></Field>
        <Field id="p-bank" label="Bank name"><input id="p-bank" name="bank_name" required autoComplete="off" /></Field>
        <Field id="p-acct" label="Account number" hint="Stored encrypted. Never shown again."><input id="p-acct" name="account_number" required autoComplete="off" /></Field>
        <p><button type="submit">Enter account</button></p>
      </form>
      <form className="card" action={enterStablecoinSettingAction}>
        <h2 style={{ marginTop: 0 }}>Set the stablecoin limits</h2>
        <p className="hint">How far the token&rsquo;s price may be from 1 before a transfer is not sent, and how long a transfer may stay unconfirmed before it is asked to stop. Applies from the date you choose, once a second administrator confirms.</p>
        <input type="hidden" name="idem" value={randomUUID()} />
        <Field id="sc-bps" label="Largest distance from the peg (basis points)" hint="50 means 0.5%."><input id="sc-bps" name="maxDepegBps" inputMode="numeric" required defaultValue="50" /></Field>
        <Field id="sc-sec" label="Seconds before an unconfirmed transfer is asked to stop"><input id="sc-sec" name="confirmSeconds" inputMode="numeric" required defaultValue="900" /></Field>
        <Field id="sc-from" label="Applies from"><input id="sc-from" name="validFrom" type="date" required /></Field>
        <Field id="sc-why" label="Why (kept on the record)"><input id="sc-why" name="reason" required minLength={10} autoComplete="off" /></Field>
        <p><button type="submit">Enter limits</button></p>
      </form>
      <form className="card" action={enterProviderApprovalAction}>
        <h2 style={{ marginTop: 0 }}>Approve a liquidity provider for auctions</h2>
        <p className="hint">The provider must already be registered as a partner of the liquidity provider type. It can bid only for the currency pair you choose, and only while its licence is valid.</p>
        <input type="hidden" name="idem" value={randomUUID()} />
        <Field id="lp-key" label="Provider key"><input id="lp-key" name="adapterKey" required pattern="[a-z0-9-]+" autoComplete="off" /></Field>
        <Field id="lp-d" label="Debtor partner is debited in"><select id="lp-d" name="debtorCurrency">{CCY.map((c) => <option key={c}>{c}</option>)}</select></Field>
        <Field id="lp-c" label="Creditor partner receives"><select id="lp-c" name="creditorCurrency" defaultValue="KES">{CCY.map((c) => <option key={c}>{c}</option>)}</select></Field>
        <Field id="lp-ref" label="Agreement or due diligence reference"><input id="lp-ref" name="reference" required autoComplete="off" /></Field>
        <Field id="lp-ev" label="Evidence file (storage key)"><input id="lp-ev" name="evidenceFile" required autoComplete="off" /></Field>
        <Field id="lp-from" label="Valid from"><input id="lp-from" name="validFrom" type="date" required /></Field>
        <Field id="lp-to" label="Valid until"><input id="lp-to" name="validTo" type="date" required /></Field>
        <p><button type="submit">Enter approval</button></p>
      </form>
      <form className="card" action={enterEvidenceAction} encType="multipart/form-data">
        <h2 style={{ marginTop: 0 }}>Record go-live evidence</h2>
        <p className="hint">Choose the signed document. It is <strong>not uploaded or kept</strong>: the fingerprint is worked out from it, and only the fingerprint, who signed and where the original is kept are recorded. A second administrator confirms.</p>
        <input type="hidden" name="idem" value={randomUUID()} />
        <Field id="ev-kind" label="What it is"><select id="ev-kind" name="kind">{EVIDENCE.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
        <Field id="ev-scope" label="Scope (optional)" hint="A partner key or country. For the auction&rsquo;s legal opinion, enter liquidity_auction."><input id="ev-scope" name="scope" autoComplete="off" /></Field>
        <Field id="ev-doc" label="The signed document"><input id="ev-doc" name="document" type="file" required /></Field>
        <Field id="ev-ref" label="Where the original is kept"><input id="ev-ref" name="reference" required minLength={3} autoComplete="off" /></Field>
        <Field id="ev-who" label="Signed by"><input id="ev-who" name="signer" required autoComplete="off" /></Field>
        <Field id="ev-until" label="Valid until (optional)"><input id="ev-until" name="validUntil" type="date" /></Field>
        <Field id="ev-sum" label="One-line summary (optional)"><input id="ev-sum" name="summary" autoComplete="off" /></Field>
        <p><button type="submit">Record evidence</button></p>
      </form>
    </Shell>
  );
}
