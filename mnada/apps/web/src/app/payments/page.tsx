import type { Metadata } from 'next';
import Link from 'next/link';
import { Shell } from '@/components/shell';
import { Badge, Flash, Pager, first } from '@/components/ui';
import { api } from '@/lib/api';
import { formatMoney, IN_PROGRESS, when } from '@/lib/format';
import { isBusiness, requireSession } from '@/lib/session';
import type { Page, PaymentRow } from '@/lib/types';

export const metadata: Metadata = { title: 'Payments' };
const TABS: Array<[string, string, string | undefined]> = [['all', 'All', undefined], ['approve', 'Needs approval', 'QUOTED'], ['progress', 'In progress', IN_PROGRESS.concat('AWAITING_FUNDS').join(',')], ['done', 'Completed', 'PAID,RECONCILED,REFUNDED,REJECTED']];

export default async function Payments({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const q = await searchParams; const s = await requireSession('/payments');
  if (!isBusiness(s)) return <Shell session={s}><p className="flash err">This page is for your organisation’s users.</p></Shell>;
  const tab = first(q.tab) ?? 'all'; const states = TABS.find((t) => t[0] === tab)?.[2];
  const page = await api<Page<PaymentRow>>(`/v1/payments?limit=20${states ? `&state=${states}` : ''}${first(q.cursor) ? `&cursor=${encodeURIComponent(first(q.cursor)!)}` : ''}`, { next: '/payments' });
  return (
    <Shell session={s} current="/payments">
      <h1>Payments</h1>
      <Flash msg={first(q.msg)} err={first(q.err)} />
      <div className="row" role="group" aria-label="Filter">
        {TABS.map(([k, label]) => <Link key={k} className={k === tab ? 'btn' : 'btn secondary'} href={`/payments?tab=${k}`} {...(k === tab ? { 'aria-current': 'true' as const } : {})}>{label}</Link>)}
        <Link className="btn" href="/payments/new">New payment</Link>
      </div>
      {page.items.length === 0 ? <p className="muted">No payments here yet.</p> : (
        <table className="stack"><thead><tr><th>Created</th><th>Recipient</th><th className="num">You pay</th><th className="num">They receive</th><th>Status</th></tr></thead><tbody>
          {page.items.map((p) => (
            <tr key={p.paymentId}>
              <td data-label="Created"><Link href={`/payments/${p.paymentId}`}>{when(p.createdAt)}</Link></td>
              <td data-label="Recipient">{p.beneficiaryName ?? '—'}</td>
              <td data-label="You pay" className="num">{formatMoney(p.amount)}</td>
              <td data-label="They receive" className="num">{p.destination ? formatMoney(p.destination) : '—'}</td>
              <td data-label="Status"><Badge state={p.state} /></td>
            </tr>))}
        </tbody></table>)}
      <Pager href={`/payments?tab=${tab}`} cursor={page.nextCursor} />
    </Shell>
  );
}
