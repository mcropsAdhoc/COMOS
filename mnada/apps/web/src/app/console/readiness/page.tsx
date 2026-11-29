import type { Metadata } from 'next';
import { Forbidden, allowed } from '@/components/guard';
import { Shell } from '@/components/shell';
import { api } from '@/lib/api';
import { when } from '@/lib/format';
import { requireSession } from '@/lib/session';

export const metadata: Metadata = { title: 'Go-live readiness' };
interface Item { id: string; title: string; status: 'met' | 'missing' | 'expired' | 'blocked_by_design'; blocking: boolean; detail: string }
interface Report { at: string; readyForLiveMoney: false; reasonNotReady: string[]; items: Item[] }
const words: Record<Item['status'], string> = { met: 'Done', missing: 'Not on file', expired: 'Expired', blocked_by_design: 'Not possible in this build' };

export default async function Readiness() {
  const s = await requireSession('/console/readiness');
  if (!allowed(s, 'mnada_operations', 'compliance_officer', 'administrator')) return <Forbidden session={s} />;
  const r = await api<Report>('/v1/ops/readiness', { next: '/console/readiness' });
  return (
    <Shell session={s} current="/console/readiness">
      <h1>Go-live readiness</h1>
      <p className="muted">Computed from what is on record, as of {when(r.at)}. This build only runs against simulators: it can list what is missing, and it cannot declare itself ready for live money.</p>
      <section className="card"><h2 style={{ marginTop: 0 }}>Not ready</h2>
        <ul>{r.reasonNotReady.map((x) => <li key={x}>{x}</li>)}</ul></section>
      <table><thead><tr><th>Requirement</th><th>Status</th><th>Detail</th></tr></thead>
        <tbody>{r.items.map((i) => (
          <tr key={i.id}><td data-label="Requirement">{i.title}</td><td data-label="Status">{words[i.status]}</td><td data-label="Detail">{i.detail}</td></tr>))}</tbody></table>
    </Shell>
  );
}
