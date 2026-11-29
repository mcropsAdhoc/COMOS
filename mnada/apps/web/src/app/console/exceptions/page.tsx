import type { Metadata } from 'next';
import Link from 'next/link';
import { Forbidden, allowed } from '@/components/guard';
import { ReasonForm } from '@/components/forms';
import { Shell } from '@/components/shell';
import { Flash, Pager, first } from '@/components/ui';
import { api } from '@/lib/api';
import { when } from '@/lib/format';
import { requireSession } from '@/lib/session';
import type { Page } from '@/lib/types';
import { resolveExceptionAction } from '../actions';

export const metadata: Metadata = { title: 'Exceptions' };
interface Ex { id: string; kind: string; paymentId: string | null; details: Record<string, unknown>; createdAt: string; resolvedAt: string | null; resolvedBy: string | null; resolution: string | null }

export default async function Exceptions({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const q = await searchParams; const s = await requireSession('/console/exceptions');
  if (!allowed(s, 'mnada_operations', 'compliance_officer', 'partner_operator')) return <Forbidden session={s} />;
  const status = first(q.status) === 'resolved' ? 'resolved' : 'open'; const kind = first(q.kind);
  const qs = `status=${status}&limit=20${kind ? `&kind=${encodeURIComponent(kind)}` : ''}${first(q.cursor) ? `&cursor=${encodeURIComponent(first(q.cursor)!)}` : ''}`;
  const page = await api<Page<Ex>>(`/v1/ops/exceptions?${qs}`, { next: '/console/exceptions' });
  const canResolve = allowed(s, 'mnada_operations', 'compliance_officer');
  const here = `/console/exceptions?status=${status}${kind ? `&kind=${encodeURIComponent(kind)}` : ''}`;
  return (
    <Shell session={s} current="/console/exceptions">
      <h1>Exceptions</h1>
      <Flash msg={first(q.msg)} err={first(q.err)} />
      <div className="row">
        <Link className={status === 'open' ? 'btn' : 'btn secondary'} href="/console/exceptions">Open</Link>
        <Link className={status === 'resolved' ? 'btn' : 'btn secondary'} href="/console/exceptions?status=resolved">Closed</Link>
        {kind ? <Link className="btn secondary" href="/console/exceptions">Clear filter: {kind}</Link> : null}
      </div>
      {page.items.length === 0 ? <p className="muted">Nothing here.</p> : page.items.map((e) => (
        <section className="card" key={e.id}>
          <h2 style={{ marginTop: 0 }}><Link href={`/console/exceptions?kind=${e.kind}`}>{e.kind}</Link></h2>
          <p className="muted">{when(e.createdAt)}{e.paymentId ? <> · <Link href={`/console/payments/${e.paymentId}`}>payment</Link></> : null}</p>
          <pre>{JSON.stringify(e.details, null, 2)}</pre>
          {e.resolvedAt ? <p>Closed by {e.resolvedBy} on {when(e.resolvedAt)}: {e.resolution}</p>
            : canResolve ? <ReasonForm action={resolveExceptionAction} fields={{ id: e.id }} label="Close this exception" back={here} reasonLabel="What was decided, and why" /> : null}
        </section>))}
      <Pager href={here} cursor={page.nextCursor} label="Next" />
    </Shell>
  );
}
