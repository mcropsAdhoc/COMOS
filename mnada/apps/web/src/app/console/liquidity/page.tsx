import type { Metadata } from 'next';
import { Forbidden, allowed } from '@/components/guard';
import { Shell } from '@/components/shell';
import { api } from '@/lib/api';
import { when } from '@/lib/format';
import { requireSession } from '@/lib/session';

export const metadata: Metadata = { title: 'Auctions and stablecoin' };
interface Auction { id: string; batch_id: string; state: string; deadline: string; amount: string; creditor_currency: string; debtor_currency: string; winner_adapter: string | null; winning_debit: string | null; bids: number }
interface Attempt { id: string; batch_id: string; seq: number; rail: string; adapter_key: string; token: string | null; outcome: string; reason: string | null; created_at: string; resolved_at: string | null }
interface Limits { maxDepegBps: number; confirmSeconds: number; source: 'approved' | 'deployment' }
const outcome: Record<string, string> = { in_flight: 'Waiting for the provider', succeeded: 'Paid', failed: 'Did not pay', cancelled: 'Stopped before it could pay' };

export default async function Liquidity() {
  const s = await requireSession('/console/liquidity');
  if (!allowed(s, 'mnada_operations', 'compliance_officer', 'partner_operator', 'administrator')) return <Forbidden session={s} />;
  const [auctions, attempts, limits] = await Promise.all([
    api<{ items: Auction[] }>('/v1/ops/auctions', { next: '/console/liquidity' }),
    api<{ items: Attempt[] }>('/v1/ops/stablecoin-attempts', { next: '/console/liquidity' }),
    api<Limits>('/v1/ops/stablecoin-settings', { next: '/console/liquidity' }),
  ]);
  return (
    <Shell session={s} current="/console/liquidity">
      <h1>Auctions and stablecoin</h1>
      <p className="muted">Both run on simulators in this build. Bid amounts stay hidden until an auction&rsquo;s deadline has passed.</p>
      <section className="card"><h2 style={{ marginTop: 0 }}>Stablecoin limits in force</h2>
        <p>Largest accepted distance from the peg: {limits.maxDepegBps} bps. Time allowed before a transfer is asked to stop: {limits.confirmSeconds} seconds. Set by {limits.source === 'approved' ? 'two administrators' : 'the deployment settings'}.</p></section>
      <h2>Auctions</h2>
      {auctions.items.length === 0 ? <p className="muted">No auctions yet.</p> : (
        <table><thead><tr><th>Deadline</th><th>State</th><th>Bids</th><th>Winner</th></tr></thead>
          <tbody>{auctions.items.map((a) => <tr key={a.id}><td data-label="Deadline">{when(a.deadline)}</td><td data-label="State">{a.state}</td><td data-label="Bids">{a.bids}</td><td data-label="Winner">{a.winner_adapter ?? '—'}</td></tr>)}</tbody></table>)}
      <h2>Stablecoin tries</h2>
      {attempts.items.length === 0 ? <p className="muted">No stablecoin transfers yet.</p> : (
        <table><thead><tr><th>Started</th><th>Provider</th><th>Result</th><th>Why</th></tr></thead>
          <tbody>{attempts.items.map((a) => <tr key={a.id}><td data-label="Started">{when(a.created_at)}</td><td data-label="Provider">{a.adapter_key}</td><td data-label="Result">{outcome[a.outcome] ?? a.outcome}</td><td data-label="Why">{a.reason ?? '—'}</td></tr>)}</tbody></table>)}
    </Shell>
  );
}
