import type { Metadata } from 'next';
import Link from 'next/link';
import { Forbidden, allowed } from '@/components/guard';
import { Shell } from '@/components/shell';
import { Card, Flash, first } from '@/components/ui';
import { api } from '@/lib/api';
import { STATUS } from '@/lib/format';
import { STAFF, requireSession } from '@/lib/session';

export const metadata: Metadata = { title: 'Overview' };
interface Summary { payments: Record<string, number>; openExceptions: Array<{ kind: string; n: number }>; batches: Record<string, number> }

export default async function Console({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const q = await searchParams; const s = await requireSession('/console');
  if (!allowed(s, ...STAFF)) return <Forbidden session={s} />;
  const sum = await api<Summary>('/v1/ops/summary', { next: '/console' });
  const open = sum.openExceptions.reduce((n, e) => n + e.n, 0);
  const attention = ['ON_HOLD', 'PAYOUT_UNKNOWN', 'PAYOUT_FAILED', 'REFUND_PENDING', 'EXPIRED'];
  return (
    <Shell session={s} current="/console">
      <h1>Overview</h1>
      <Flash msg={first(q.msg)} err={first(q.err)} />
      <div className="grid">
        <Link className="card stat" href="/console/exceptions"><b>{open}</b>Open exceptions</Link>
        {attention.map((st) => <Link key={st} className="card stat" href={`/console/payments?state=${st}`}><b>{sum.payments[st] ?? 0}</b>{STATUS[st]?.label}</Link>)}
        <Link className="card stat" href="/console/netting"><b>{(sum.batches.residual_review ?? 0) + (sum.batches.needs_attention ?? 0)}</b>Netting needs a person</Link>
      </div>
      <Card title="Payments by status">
        <table className="stack"><thead><tr><th>Status</th><th className="num">Payments</th></tr></thead><tbody>
          {Object.entries(sum.payments).sort().map(([k, n]) => <tr key={k}><td data-label="Status"><Link href={`/console/payments?state=${k}`}>{STATUS[k]?.label ?? k}</Link></td><td data-label="Payments" className="num">{n}</td></tr>)}
        </tbody></table>
      </Card>
      {open > 0 ? <Card title="Open exceptions by kind"><ul>{sum.openExceptions.map((e) => <li key={e.kind}><Link href={`/console/exceptions?kind=${e.kind}`}>{e.kind}</Link>: {e.n}</li>)}</ul></Card> : null}
    </Shell>
  );
}
