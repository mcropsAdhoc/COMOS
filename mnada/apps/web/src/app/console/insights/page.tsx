import type { Metadata } from 'next';
import Link from 'next/link';
import { Forbidden, allowed } from '@/components/guard';
import { Shell } from '@/components/shell';
import { Badge } from '@/components/ui';
import { api } from '@/lib/api';
import { requireSession } from '@/lib/session';

export const metadata: Metadata = { title: 'Insights' };
interface T { id: string; priority: number; factors: string[]; runbook: string; suggestion: string; similar: Array<{ id: string; similarity: number; resolution: string }> }
interface F { usable: boolean; reason: string; days: number; expectedOffsetBps: number; expectedResidualKes: string; creditor: string | null; backtest: { mapeBps: number | null; folds: number }; advice: { level: string; text: string }; nextUgkeKes: string; nextKeugKes: string }
interface Ex { id: string; kind: string; paymentId: string | null; details: Record<string, unknown>; createdAt: string }

export default async function Insights() {
  const s = await requireSession('/console/insights');
  if (!allowed(s, 'mnada_operations', 'compliance_officer', 'partner_operator', 'administrator')) return <Forbidden session={s} />;
  const canForecast = allowed(s, 'mnada_operations', 'partner_operator', 'administrator');
  const [tri, fc, ex] = await Promise.all([
    api<{ items: T[] }>('/v1/ops/insights/exceptions', { next: '/console/insights' }),
    canForecast ? api<F>('/v1/ops/insights/forecast', { next: '/console/insights' }) : Promise.resolve(null),
    api<{ items: Ex[] }>('/v1/ops/exceptions?status=open&kind=monitoring_review&limit=20', { next: '/console/insights' }),
  ]);
  return (
    <Shell session={s} current="/console/insights">
      <h1>Insights</h1>
      <p className="muted">Advice for people. Nothing on this page approves, releases, holds, pays or closes anything. Every item shows what it was based on, and a person decides.</p>

      <section className="card"><h2 style={{ marginTop: 0 }}>Payments flagged for a look</h2>
        {ex.items.length === 0 ? <p className="muted">None. Payments that look unusual for their business are listed here; they are not held.</p> : ex.items.map((e) => (
          <div key={e.id} style={{ margin: '.6rem 0' }}>
            <p><strong>{e.paymentId ? <Link href={`/console/payments/${e.paymentId}`}>Payment {e.paymentId.slice(0, 8)}</Link> : 'Payment'}</strong> <span className="badge info">score {String(e.details.score)}</span></p>
            <ul>{(e.details.signals as Array<{ rule: string; detail: string }>).map((x) => <li key={x.rule}><strong>{x.rule.replace(/_/g, ' ')}</strong>: {x.detail}</li>)}</ul>
          </div>))}
      </section>

      <section className="card"><h2 style={{ marginTop: 0 }}>Open exceptions, most urgent first</h2>
        {tri.items.length === 0 ? <p className="muted">No open exceptions.</p> : (
          <table><thead><tr><th>Priority</th><th>Why</th><th>Suggestion</th></tr></thead><tbody>{tri.items.slice(0, 15).map((t) => (
            <tr key={t.id}><td data-label="Priority"><Badge state={t.priority >= 70 ? 'REJECTED' : t.priority >= 45 ? 'ON_HOLD' : 'PAID'} /> {t.priority}</td><td data-label="Why">{t.factors.join('; ') || 'routine'}</td><td data-label="Suggestion" style={{ whiteSpace: 'normal' }}>{t.suggestion}</td></tr>))}</tbody></table>)}
        <p className="hint">Similar earlier cases are quoted for comparison only. Close an exception on the Exceptions page, with your own written decision.</p>
      </section>

      {fc ? (
        <section className="card"><h2 style={{ marginTop: 0 }}>Expected flows and liquidity</h2>
          {!fc.usable ? <p>No forecast yet: {fc.reason}. Forecasts need real history; none is made up.</p> : (
            <dl className="kv"><dt>Expected offset</dt><dd>{(fc.expectedOffsetBps / 100).toFixed(1)}%</dd><dt>Expected to cross the border</dt><dd>KES {fc.expectedResidualKes} (minor units){fc.creditor ? `, to the ${fc.creditor === 'KE' ? 'Kenya' : 'Uganda'} partner` : ''}</dd>
              <dt>How accurate this method has been</dt><dd>{fc.backtest.mapeBps === null ? 'not measured' : `off by about ${(fc.backtest.mapeBps / 100).toFixed(0)}% over ${fc.backtest.folds} past days`}</dd></dl>)}
          <p><strong>{fc.advice.level === 'act' ? 'Act: ' : fc.advice.level === 'watch' ? 'Watch: ' : ''}</strong>{fc.advice.text}</p>
        </section>) : null}
    </Shell>
  );
}
