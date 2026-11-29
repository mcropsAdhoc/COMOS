import type { Metadata } from 'next';
import Link from 'next/link';
import { Shell } from '@/components/shell';
import { Flash, first } from '@/components/ui';
import { api } from '@/lib/api';
import { countryName } from '@/lib/format';
import { hasAny, isBusiness, requireSession } from '@/lib/session';
import type { BeneficiaryRow, Page } from '@/lib/types';

export const metadata: Metadata = { title: 'Recipients' };

export default async function Beneficiaries({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const q = await searchParams; const s = await requireSession('/beneficiaries');
  if (!isBusiness(s)) return <Shell session={s}><p className="flash err">This page is for your organisation’s users.</p></Shell>;
  const list = await api<Page<BeneficiaryRow>>('/v1/beneficiaries', { next: '/beneficiaries' });
  return (
    <Shell session={s} current="/beneficiaries">
      <h1>Recipients</h1>
      <Flash msg={first(q.msg)} err={first(q.err)} />
      {hasAny(s, 'business_maker') ? <p><Link className="btn" href="/beneficiaries/new">Add a recipient</Link></p> : null}
      {list.items.length === 0 ? <p className="muted">No recipients yet.</p> : (
        <table className="stack"><thead><tr><th>Name</th><th>Country</th><th>Paid by</th><th>Checks</th></tr></thead><tbody>
          {list.items.map((b) => <tr key={b.id}><td data-label="Name">{b.name}</td><td data-label="Country">{countryName(b.country)}</td><td data-label="Paid by">{b.payoutMethod === 'bank' ? 'Bank account' : 'Mobile money'}</td><td data-label="Checks">{b.screeningStatus === 'clear' ? 'Cleared' : b.screeningStatus === 'pending' ? 'Not checked yet' : 'Under review'}</td></tr>)}
        </tbody></table>)}
      <p className="hint">Account details are stored encrypted and are never shown again.</p>
    </Shell>
  );
}
