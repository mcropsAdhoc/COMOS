import type { Metadata } from 'next';
import Link from 'next/link';
import { Forbidden, allowed } from '@/components/guard';
import { ReasonForm } from '@/components/forms';
import { Shell } from '@/components/shell';
import { Badge, Card, Flash, first } from '@/components/ui';
import { api } from '@/lib/api';
import { formatMoney, STATUS, when } from '@/lib/format';
import { STAFF, requireSession } from '@/lib/session';
import type { PaymentDetail, TimelineItem } from '@/lib/types';
import { complianceAction } from '../../actions';

export const metadata: Metadata = { title: 'Payment' };
interface Detail {
  payment: PaymentDetail; timeline: TimelineItem[];
  quote: { fee_amount: string; fee_bps: number; dest_amount: string; dest_currency: string; source_currency: string; source_amount: string; rate_text: string; expires_at: string; source_partner: string; dest_partner: string; policy_version: string } | null;
  transfers: Array<{ kind: string; adapter_key: string; state: string; amount: string; currency: string; external_ref: string | null; attempts: number }>;
  exceptions: Array<{ id: string; kind: string; details: Record<string, unknown>; resolved_at: string | null }>;
  organisation: { id: string; legal_name: string; kyb_status: string; screening_status: string; risk_tier: string }; beneficiary: { name: string; country: string; payout_method: string; screening_status: string } | null;
}
const HOLDABLE = ['SUBMITTED', 'SCREENING', 'QUOTED', 'APPROVED', 'AWAITING_FUNDS', 'FUNDED', 'RESERVED'];
const REJECTABLE = ['SUBMITTED', 'SCREENING', 'QUOTED', 'APPROVED'];

export default async function ConsolePayment({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { id } = await params; const q = await searchParams; const here = `/console/payments/${id}`; const s = await requireSession(here);
  if (!allowed(s, ...STAFF)) return <Forbidden session={s} />;
  const d = await api<Detail>(`/v1/ops/payments/${id}`, { next: here }); const p = d.payment;
  const compliance = allowed(s, 'compliance_officer');
  return (
    <Shell session={s} current="/console/payments">
      <h1>Payment of {formatMoney(p.amount)}</h1>
      <Flash msg={first(q.msg)} err={first(q.err)} />
      <Card>
        <p><Badge state={p.state} /> {p.state === 'ON_HOLD' && p.heldFrom ? <span className="muted">held from {STATUS[p.heldFrom]?.label}</span> : null}</p>
        <dl className="kv">
          <dt>Organisation</dt><dd>{d.organisation.legal_name} <span className="muted">(KYB {d.organisation.kyb_status}, screening {d.organisation.screening_status}, risk {d.organisation.risk_tier})</span></dd>
          <dt>Recipient</dt><dd>{d.beneficiary ? `${d.beneficiary.name}, ${d.beneficiary.country}, ${d.beneficiary.payout_method} (screening ${d.beneficiary.screening_status})` : '—'}</dd>
          <dt>Route</dt><dd>{p.sourceCountry} to {p.destinationCountry}</dd>
          <dt>Created by</dt><dd>{p.makerId}</dd><dt>Approved by</dt><dd>{p.approverId ?? '—'}</dd>
          {p.fundsReceived ? <><dt>Funds received</dt><dd>{p.receivedAmount} (minor units)</dd></> : null}
        </dl>
      </Card>
      {d.quote ? <Card title="Quote"><dl className="kv">
        <dt>Fee</dt><dd>{d.quote.fee_amount} ({d.quote.fee_bps} bps)</dd><dt>Recipient gets</dt><dd>{formatMoney({ amount: d.quote.dest_amount, currency: d.quote.dest_currency.trim() })}</dd>
        <dt>Rate</dt><dd>{d.quote.rate_text}</dd><dt>Expires</dt><dd>{when(d.quote.expires_at)}</dd><dt>Partners</dt><dd>{d.quote.source_partner} → {d.quote.dest_partner}</dd><dt>Policy</dt><dd>{d.quote.policy_version}</dd></dl></Card> : null}
      {d.transfers.length ? <Card title="Partner transfers"><table className="stack"><thead><tr><th>Kind</th><th>Partner</th><th className="num">Amount</th><th>State</th><th>Reference</th></tr></thead><tbody>
        {d.transfers.map((t) => <tr key={t.kind}><td data-label="Kind">{t.kind}</td><td data-label="Partner">{t.adapter_key}</td><td data-label="Amount" className="num">{formatMoney({ amount: t.amount, currency: t.currency.trim() })}</td><td data-label="State">{t.state} ({t.attempts} tries)</td><td data-label="Reference">{t.external_ref ?? '—'}</td></tr>)}</tbody></table></Card> : null}
      {d.exceptions.length ? <Card title="Exceptions"><ul>{d.exceptions.map((e) => <li key={e.id}><Link href={`/console/exceptions?kind=${e.kind}`}>{e.kind}</Link>{e.resolved_at ? ' (closed)' : ''}</li>)}</ul></Card> : null}

      {compliance ? (
        <Card title="Compliance actions">
          {HOLDABLE.includes(p.state) ? <ReasonForm action={complianceAction} fields={{ id: p.id, act: 'hold' }} label="Place on hold" secondary /> : null}
          {p.state === 'ON_HOLD' ? <ReasonForm action={complianceAction} fields={{ id: p.id, act: 'release' }} label="Release (back to where it was held)" /> : null}
          {p.state === 'ON_HOLD' || p.state === 'EXPIRED' ? <ReasonForm action={complianceAction} fields={{ id: p.id, act: 'refund' }} label="Refund the funds received" secondary /> : null}
          {REJECTABLE.includes(p.state) || p.state === 'ON_HOLD' ? <ReasonForm action={complianceAction} fields={{ id: p.id, act: 'reject' }} label="Reject (only if no funds were received)" danger /> : null}
          {!HOLDABLE.includes(p.state) && p.state !== 'ON_HOLD' && p.state !== 'EXPIRED' ? <p className="muted">No compliance action applies in this status.</p> : null}
        </Card>) : null}

      <Card title="History">
        <ol className="timeline">{d.timeline.map((e, i) => <li key={`${e.at}${i}`}><strong>{STATUS[e.to ?? '']?.label ?? e.to}</strong> <span className="muted">{when(e.at)} · {e.by ?? 'system'}</span>{e.reason ? <><br />{e.reason}</> : null}</li>)}</ol>
      </Card>
    </Shell>
  );
}
