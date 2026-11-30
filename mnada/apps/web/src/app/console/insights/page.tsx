import type { Metadata } from 'next';
import Link from 'next/link';
import { Forbidden, allowed } from '@/components/guard';
import { Shell } from '@/components/shell';
import { Badge } from '@/components/ui';
import { api } from '@/lib/api';
import { requireSession } from '@/lib/session';
import { randomUUID } from 'node:crypto';
import { Flash, first } from '@/components/ui';
import { feedbackAction } from '../actions';

export const metadata: Metadata = { title: 'Insights' };
interface T { id: string; priority: number; factors: string[]; runbook: string; suggestion: string; similar: Array<{ id: string; similarity: number; resolution: string }> }
interface F { usable: boolean; reason: string; days: number; expectedOffsetBps: number; expectedResidualKes: string; creditor: string | null; backtest: { mapeBps: number | null; folds: number }; advice: { level: string; text: string }; nextUgkeKes: string; nextKeugKes: string }
interface Q { enough: boolean; minSample: number; flaggedReviewed: number; precisionPct: number | null; precisionInterval: [number, number] | null; byRule: Array<{ rule: string; reviewed: number; useful: number; precisionPct: number | null }>; auditReviewed: number; auditUseful: number; missRatePct: number | null; missInterval: [number, number] | null; recommendation: { reviewAt: number | null; why: string }; pendingReviews: number; reviewAt: number }
interface Ex { id: string; kind: string; paymentId: string | null; details: Record<string, unknown>; createdAt: string }

export default async function Insights({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const q = await searchParams; const s = await requireSession('/console/insights');
  if (!allowed(s, 'mnada_operations', 'compliance_officer', 'partner_operator', 'administrator')) return <Forbidden session={s} />;
  const canForecast = allowed(s, 'mnada_operations', 'partner_operator', 'administrator');
  const [tri, fc, ex, ql, samples] = await Promise.all([
    api<{ items: T[] }>('/v1/ops/insights/exceptions', { next: '/console/insights' }),
    canForecast ? api<F>('/v1/ops/insights/forecast', { next: '/console/insights' }) : Promise.resolve(null),
    api<{ items: Ex[] }>('/v1/ops/exceptions?status=open&kind=monitoring_review&limit=20', { next: '/console/insights' }),
    api<Q>('/v1/ops/insights/quality', { next: '/console/insights' }),
    api<{ items: Ex[] }>('/v1/ops/exceptions?status=open&kind=monitoring_sample&limit=10', { next: '/console/insights' }),
  ]);
  const canReview = allowed(s, 'mnada_operations', 'compliance_officer');
  const Verdict = ({ id }: { id: string }) => canReview ? (
    <form action={feedbackAction} style={{ margin: '.4rem 0' }}>
      <input type="hidden" name="id" value={id} /><input type="hidden" name="idem" value={randomUUID()} />
      <label htmlFor={`v-${id}`}>Was this worth a look? A short reason, kept on the record</label>
      <input id={`v-${id}`} name="reason" required minLength={5} autoComplete="off" />
      <div className="row"><button type="submit" name="verdict" value="useful">Useful</button><button type="submit" name="verdict" value="not_useful" className="secondary">Not useful</button></div>
    </form>) : null;
  return (
    <Shell session={s} current="/console/insights">
      <h1>Insights</h1>
      <Flash msg={first(q.msg)} err={first(q.err)} />
      <p className="muted">Advice for people. Nothing on this page approves, releases, holds, pays or closes anything. Every item shows what it was based on, and a person decides.</p>

      <section className="card"><h2 style={{ marginTop: 0 }}>Payments flagged for a look</h2>
        {ex.items.length === 0 ? <p className="muted">None. Payments that look unusual for their business are listed here; they are not held.</p> : ex.items.map((e) => (
          <div key={e.id} style={{ margin: '.6rem 0' }}>
            <p><strong>{e.paymentId ? <Link href={`/console/payments/${e.paymentId}`}>Payment {e.paymentId.slice(0, 8)}</Link> : 'Payment'}</strong> <span className="badge info">score {String(e.details.score)}</span></p>
            <ul>{(e.details.signals as Array<{ rule: string; detail: string }>).map((x) => <li key={x.rule}><strong>{x.rule.replace(/_/g, ' ')}</strong>: {x.detail}</li>)}</ul>
            <Verdict id={e.paymentId ?? ''} />
          </div>))}
      </section>

      <section className="card"><h2 style={{ marginTop: 0 }}>Audit sample: payments that were not flagged</h2>
        <p className="muted">A small random share of unflagged payments is queued for a quick look. This is the only way to learn what the flags miss.</p>
        {samples.items.length === 0 ? <p className="muted">None waiting.</p> : samples.items.map((e) => (
          <div key={e.id} style={{ margin: '.6rem 0' }}><p>{e.paymentId ? <Link href={`/console/payments/${e.paymentId}`}>Payment {e.paymentId.slice(0, 8)}</Link> : 'Payment'} <span className="badge info">score {String(e.details.score)}</span></p>
            <p className="muted">Anything here that should have been flagged? &ldquo;Useful&rdquo; means it should have been.</p><Verdict id={e.paymentId ?? ''} /></div>))}
      </section>

      <section className="card"><h2 style={{ marginTop: 0 }}>How good the flags have been</h2>
        {!ql.enough ? <p>{ql.flaggedReviewed} of the {ql.minSample} verdicts needed are in. Until then there is no number to trust, so none is shown. {ql.pendingReviews} waiting for a verdict.</p> : (
          <dl className="kv"><dt>Flags reviewers found useful</dt><dd>{ql.precisionPct}% of {ql.flaggedReviewed}{ql.precisionInterval ? ` (plausibly ${ql.precisionInterval[0]}% to ${ql.precisionInterval[1]}%)` : ''}</dd>
            <dt>Estimated miss rate</dt><dd>{ql.missRatePct === null ? 'no audit sample reviewed yet' : `${ql.missRatePct}% of ${ql.auditReviewed} unflagged payments looked at${ql.missInterval ? ` (plausibly ${ql.missInterval[0]}% to ${ql.missInterval[1]}%)` : ''}`}</dd>
            <dt>Suggested threshold</dt><dd>{ql.recommendation.reviewAt ?? 'none yet'} (now {ql.reviewAt}). {ql.recommendation.why}</dd></dl>)}
        {ql.byRule.length ? <div className="scroll"><table><thead><tr><th>Signal</th><th>Reviewed</th><th>Useful</th></tr></thead><tbody>{ql.byRule.map((r) => <tr key={r.rule}><td data-label="Signal">{r.rule.replace(/_/g, ' ')}</td><td data-label="Reviewed">{r.reviewed}</td><td data-label="Useful">{r.precisionPct}%</td></tr>)}</tbody></table></div> : null}
        <p className="hint">Suggestions only. The setting is changed by a person on the deployment, never by this page.</p>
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
