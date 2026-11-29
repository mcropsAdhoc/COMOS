import { randomUUID } from 'node:crypto';
import type { Metadata } from 'next';
import Link from 'next/link';
import { Forbidden, allowed } from '@/components/guard';
import { Shell } from '@/components/shell';
import { Card, Field, Flash, first } from '@/components/ui';
import { api } from '@/lib/api';
import { COUNTRIES, countryName } from '@/lib/format';
import { requireSession } from '@/lib/session';
import { createOrganisationAction } from '../actions';

export const metadata: Metadata = { title: 'Organisations' };
interface Org { id: string; legalName: string; country: string; registrationNumber: string; kybStatus: string; screeningStatus: string; riskTier: string }

export default async function Organisations({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const q = await searchParams; const s = await requireSession('/console/organisations');
  if (!allowed(s, 'mnada_operations', 'compliance_officer', 'administrator')) return <Forbidden session={s} />;
  const orgs = await api<{ items: Org[] }>('/v1/ops/organisations', { next: '/console/organisations' });
  return (
    <Shell session={s} current="/console/organisations">
      <h1>Organisations</h1>
      <Flash msg={first(q.msg)} err={first(q.err)} />
      {allowed(s, 'mnada_operations', 'administrator') ? (
        <form className="card" action={createOrganisationAction}>
          <h2 style={{ marginTop: 0 }}>Start onboarding</h2>
          <input type="hidden" name="idem" value={randomUUID()} />
          <Field id="legalName" label="Legal name"><input id="legalName" name="legalName" required autoComplete="off" /></Field>
          <Field id="country" label="Country"><select id="country" name="country">{Object.entries(COUNTRIES).map(([c, n]) => <option key={c} value={c}>{n}</option>)}</select></Field>
          <Field id="registrationNumber" label="Registration number"><input id="registrationNumber" name="registrationNumber" required autoComplete="off" /></Field>
          <p><button type="submit">Create organisation</button></p>
        </form>) : null}
      <Card>
        <table className="stack"><thead><tr><th>Name</th><th>Country</th><th>Verification</th><th>Screening</th><th>Risk</th></tr></thead><tbody>
          {orgs.items.map((o) => <tr key={o.id}><td data-label="Name"><Link href={`/console/organisations/${o.id}`}>{o.legalName}</Link></td><td data-label="Country">{countryName(o.country)}</td><td data-label="Verification">{o.kybStatus}</td><td data-label="Screening">{o.screeningStatus}</td><td data-label="Risk">{o.riskTier}</td></tr>)}
        </tbody></table>
        {orgs.items.length === 0 ? <p className="muted">None yet.</p> : null}
      </Card>
    </Shell>
  );
}
