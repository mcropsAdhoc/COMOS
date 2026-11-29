import type { Metadata } from 'next';
import Link from 'next/link';
import { Forbidden, allowed } from '@/components/guard';
import { Shell } from '@/components/shell';
import { Badge, Pager, first } from '@/components/ui';
import { api } from '@/lib/api';
import { formatMoney, when } from '@/lib/format';
import { STAFF, requireSession } from '@/lib/session';
import type { Page, PaymentRow } from '@/lib/types';

export const metadata: Metadata = { title: 'Payments' };

export default async function ConsolePayments({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const q = await searchParams; const s = await requireSession('/console/payments');
  if (!allowed(s, ...STAFF)) return <Forbidden session={s} />;
  const state = first(q.state);
  const page = await api<Page<PaymentRow>>(`/v1/ops/payments?limit=25${state ? `&state=${encodeURIComponent(state)}` : ''}${first(q.cursor) ? `&cursor=${encodeURIComponent(first(q.cursor)!)}` : ''}`, { next: '/console/payments' });
  return (
    <Shell session={s} current="/console/payments">
      <h1>Payments{state ? <> · <Badge state={state} /></> : null}</h1>
      {state ? <p><Link className="btn secondary" href="/console/payments">Show all</Link></p> : null}
      <table className="stack"><thead><tr><th>Created</th><th>Organisation</th><th>Recipient</th><th className="num">Amount</th><th>Status</th></tr></thead><tbody>
        {page.items.map((p) => (
          <tr key={p.paymentId}>
            <td data-label="Created"><Link href={`/console/payments/${p.paymentId}`}>{when(p.createdAt)}</Link></td>
            <td data-label="Organisation">{p.organisationName}</td><td data-label="Recipient">{p.beneficiaryName ?? '—'}</td>
            <td data-label="Amount" className="num">{formatMoney(p.amount)}</td><td data-label="Status"><Badge state={p.state} /></td>
          </tr>))}
      </tbody></table>
      {page.items.length === 0 ? <p className="muted">No payments.</p> : null}
      <Pager href={`/console/payments${state ? `?state=${state}` : ''}`} cursor={page.nextCursor} label="Older" />
    </Shell>
  );
}
