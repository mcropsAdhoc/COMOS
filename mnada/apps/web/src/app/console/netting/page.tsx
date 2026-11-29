import type { Metadata } from 'next';
import { Forbidden, allowed } from '@/components/guard';
import { Button, ReasonForm } from '@/components/forms';
import { Shell } from '@/components/shell';
import { Card, Flash, first } from '@/components/ui';
import { api } from '@/lib/api';
import { bpsPercent, when } from '@/lib/format';
import { STAFF, requireSession } from '@/lib/session';
import { acceptFxMoveAction, runNettingAction } from '../actions';

export const metadata: Metadata = { title: 'Netting' };
interface Batch { id: string; partnerA: string; partnerB: string; currencyA: string; currencyB: string; state: string; grossAtoB: string; grossBtoA: string; offset: string; residual: string; offsetBps: number; creditor: 'A' | 'B' | null; itemCount: number; createdAt: string;
  transfer: { rail: string; amount: string; estimatedDebit: string; debited: string | null; state: string } | null }

export default async function Netting({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const q = await searchParams; const s = await requireSession('/console/netting');
  if (!allowed(s, ...STAFF)) return <Forbidden session={s} />;
  const b = await api<{ items: Batch[] }>('/v1/ops/netting-batches', { next: '/console/netting' });
  const ops = allowed(s, 'mnada_operations');
  return (
    <Shell session={s} current="/console/netting">
      <h1>Netting</h1>
      <Flash msg={first(q.msg)} err={first(q.err)} />
      <Card><p>Payments between a pair of partners offset each other. Only the difference crosses the border. Payouts never wait for netting.</p>
        {ops ? <Button action={runNettingAction} label="Net all paid payments now" /> : null}</Card>
      {b.items.map((x) => (
        <section className="card" key={x.id}>
          <h2 style={{ marginTop: 0 }}>{x.partnerA} ↔ {x.partnerB} <span className="badge info">{x.state}</span></h2>
          <p className="muted">{when(x.createdAt)} · {x.itemCount} payments</p>
          <dl className="kv">
            <dt>{x.partnerA} → {x.partnerB}</dt><dd>{x.currencyA} {x.grossAtoB} (minor units)</dd>
            <dt>{x.partnerB} → {x.partnerA}</dt><dd>{x.currencyA} {x.grossBtoA} (minor units)</dd>
            <dt>Offset</dt><dd><strong>{x.currencyA} {x.offset}</strong> ({bpsPercent(x.offsetBps)}%)</dd>
            <dt>Crosses the border</dt><dd><strong>{x.currencyA} {x.residual}</strong></dd>
            {x.transfer ? <><dt>Transfer</dt><dd>{x.transfer.rail}, {x.transfer.state}; estimated debit {x.transfer.estimatedDebit}{x.transfer.debited ? `, actual ${x.transfer.debited}` : ''}</dd></> : null}
          </dl>
          {x.state === 'residual_review' && ops ? <><p className="flash err" role="alert">The currency moved a lot since netting. Nothing was sent. Check the rate, then accept it.</p><ReasonForm action={acceptFxMoveAction} fields={{ id: x.id }} label="Accept the new rate and send" reasonLabel="Why the new rate is right (at least 10 characters)" /></> : null}
          {x.state === 'needs_attention' ? <p className="flash err" role="alert">This batch needs a person. See the exceptions.</p> : null}
        </section>))}
      {b.items.length === 0 ? <p className="muted">No netting yet.</p> : null}
    </Shell>
  );
}
