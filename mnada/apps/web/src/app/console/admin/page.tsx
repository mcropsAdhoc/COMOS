import { randomUUID } from 'node:crypto';
import type { Metadata } from 'next';
import { Forbidden, allowed } from '@/components/guard';
import { Button } from '@/components/forms';
import { Shell } from '@/components/shell';
import { Card, Field, Flash, first } from '@/components/ui';
import { api } from '@/lib/api';
import { COUNTRIES, when } from '@/lib/format';
import { requireSession } from '@/lib/session';
import { confirmAction, enterApprovalAction, enterFeeAction, enterPartnerAccountAction } from '../actions';

export const metadata: Metadata = { title: 'Administration' };
interface Pending { approvals: Array<{ id: string; country: string; rail: string; reference: string; valid_from: string; valid_to: string; entered_by: string }>; fees: Array<{ id: string; source_country: string | null; destination_country: string | null; bps: number; valid_from: string; entered_by: string }>; partnerAccounts: Array<{ id: string; adapter_key: string; currency: string; entered_by: string }> }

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
        </ul>
        {p.approvals.length + p.fees.length + p.partnerAccounts.length === 0 ? <p className="muted">Nothing is waiting.</p> : null}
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
    </Shell>
  );
}
