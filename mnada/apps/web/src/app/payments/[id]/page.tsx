import { randomUUID } from 'node:crypto';
import type { Metadata } from 'next';
import { Shell } from '@/components/shell';
import { Badge, Card, Flash, first } from '@/components/ui';
import { api } from '@/lib/api';
import { bpsPercent, formatMoney, IN_PROGRESS, STATUS, when } from '@/lib/format';
import { hasAny, isBusiness, requireSession } from '@/lib/session';
import type { PaymentDetail, TimelineItem } from '@/lib/types';
interface Explain { headline: string; headlineText: string; whatHappened: string[]; whatHappensNext: string; whoActs: string; typicalWait: string; needsYourAction: boolean }
import { approveAction, requoteAction, submitAction } from '../actions';

export const metadata: Metadata = { title: 'Payment' };

export default async function PaymentPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { id } = await params; const q = await searchParams; const here = `/payments/${id}`; const s = await requireSession(here);
  if (!isBusiness(s)) return <Shell session={s}><p className="flash err">This page is for your organisation’s users.</p></Shell>;
  const [p, ev, why] = await Promise.all([api<PaymentDetail>(`/v1/payments/${id}`, { next: here }), api<{ items: TimelineItem[] }>(`/v1/payments/${id}/events`, { next: here }), api<Explain>(`/v1/payments/${id}/explain`, { next: here }).catch(() => null)]);
  const st = STATUS[p.state];
  const quoteLive = p.quote ? new Date(p.quote.expiresAt).getTime() > Date.now() : false;
  const mine = p.makerId === s.userId;
  const refresh = IN_PROGRESS.includes(p.state) || p.state === 'AWAITING_FUNDS';
  return (
    <Shell session={s} current="/payments">
      {refresh ? <meta httpEquiv="refresh" content="10" /> : null}
      <h1>Payment of {formatMoney(p.amount)}</h1>
      <Flash msg={first(q.msg)} err={first(q.err)} />
      <Card>
        <p><Badge state={p.state} /></p>
        <p>{st?.next}</p>
        <div className="row">
          {hasAny(s, 'business_maker') && mine && p.state === 'DRAFT' ? <form action={submitAction}><input type="hidden" name="id" value={p.id} /><input type="hidden" name="idem" value={randomUUID()} /><button type="submit">Submit for processing</button></form> : null}
          {hasAny(s, 'business_approver') && !mine && p.state === 'QUOTED' && quoteLive ? <form action={approveAction}><input type="hidden" name="id" value={p.id} /><input type="hidden" name="idem" value={randomUUID()} /><button type="submit">Approve this payment</button></form> : null}
          {hasAny(s, 'business_maker') && mine && p.state === 'EXPIRED' ? <form action={requoteAction}><input type="hidden" name="id" value={p.id} /><input type="hidden" name="idem" value={randomUUID()} /><button type="submit">Get a new quote</button></form> : null}
        </div>
        {hasAny(s, 'business_approver') && mine && p.state === 'QUOTED' ? <p className="hint">You created this payment, so a different approver must approve it.</p> : null}
      </Card>

      {p.quote ? (
        <Card title="Quote">
          <dl className="kv">
            <dt>You pay</dt><dd>{formatMoney(p.quote.source)}</dd>
            <dt>Our fee</dt><dd>{formatMoney(p.quote.fee)} ({bpsPercent(p.quote.fee.bps)}%)</dd>
            <dt>Converted</dt><dd>{formatMoney(p.quote.net)}</dd>
            <dt>Rate</dt><dd>1 {p.quote.source.currency} = {p.quote.rate} {p.quote.destination.currency}</dd>
            <dt>Recipient receives</dt><dd><strong>{formatMoney(p.quote.destination)}</strong></dd>
            <dt>{quoteLive ? 'Valid until' : 'Expired'}</dt><dd>{when(p.quote.expiresAt)}</dd>
          </dl>
        </Card>) : null}

      {p.funding ? (
        <Card title="Pay this amount to our partner">
          <dl className="kv">
            <dt>Amount</dt><dd><strong>{formatMoney(p.funding.amount)}</strong></dd>
            <dt>Pay to</dt><dd>{p.funding.partner ?? 'our collection partner'}</dd>
            <dt>Reference</dt><dd><strong>{p.funding.reference}</strong></dd>
          </dl>
          <p className="hint">Use exactly this amount and reference. A different amount means the payment is held and your money is returned.</p>
        </Card>) : null}

      {why ? (
        <Card title="In plain words">
          <p><strong>{why.headline}</strong></p>
          {why.whatHappened.length ? <ul>{why.whatHappened.map((x) => <li key={x}>{x}</li>)}</ul> : null}
          <p>{why.whatHappensNext}</p>
          <p className="muted">Next to act: {why.whoActs}. Usually: {why.typicalWait}.{why.needsYourAction ? ' This needs you.' : ''}</p>
          <p className="hint">Written automatically from the facts of this payment. It explains; it never approves or changes anything.</p>
        </Card>) : null}

      <Card title="Progress">
        <ol className="timeline">{ev.items.map((e, i) => <li key={`${e.at}${i}`}><strong>{STATUS[e.to ?? '']?.label ?? e.to}</strong><br /><span className="muted">{when(e.at)}</span></li>)}</ol>
      </Card>
    </Shell>
  );
}
