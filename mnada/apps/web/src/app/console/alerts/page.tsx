import type { Metadata } from 'next';
import { Forbidden, allowed } from '@/components/guard';
import { Shell } from '@/components/shell';
import { Badge } from '@/components/ui';
import { api } from '@/lib/api';
import { when } from '@/lib/format';
import { requireSession } from '@/lib/session';

export const metadata: Metadata = { title: 'Alerts' };
interface Active { key: string; severity: 'critical' | 'warning'; title: string; detail: Record<string, unknown>; runbook: string; first_seen: string; last_seen: string }
interface Recent { key: string; severity: string; title: string; runbook: string; first_seen: string; resolved_at: string }

export default async function Alerts() {
  const s = await requireSession('/console/alerts');
  if (!allowed(s, 'mnada_operations', 'compliance_officer', 'partner_operator', 'administrator')) return <Forbidden session={s} />;
  const { active, recent } = await api<{ active: Active[]; recent: Recent[] }>('/v1/ops/alerts', { next: '/console/alerts' });
  return (
    <Shell session={s} current="/console/alerts">
      <h1>Alerts</h1>
      <p className="muted">What needs a person now. Each alert names the runbook that says what to do. Alerts close by themselves when the cause is gone.</p>
      {active.length === 0 ? <p>Nothing needs attention.</p> : active.map((a) => (
        <section className="card" key={a.key}>
          <h2 style={{ marginTop: 0 }}>{a.title} <Badge state={a.severity} /></h2>
          <p className="muted">Open since {when(a.first_seen)} · last seen {when(a.last_seen)}</p>
          <p>Runbook: <code>{a.runbook}</code></p>
          <pre>{JSON.stringify(a.detail, null, 2)}</pre>
        </section>))}
      <h2>Recently resolved</h2>
      {recent.length === 0 ? <p className="muted">None yet.</p> : (
        <table><thead><tr><th>Alert</th><th>Opened</th><th>Resolved</th></tr></thead>
          <tbody>{recent.map((r, i) => <tr key={`${r.key}${i}`}><td data-label="Alert">{r.title}</td><td data-label="Opened">{when(r.first_seen)}</td><td data-label="Resolved">{when(r.resolved_at)}</td></tr>)}</tbody></table>)}
    </Shell>
  );
}
