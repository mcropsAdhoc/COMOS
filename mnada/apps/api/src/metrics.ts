import type { Db } from './db.js';

/** A small, dependency-free metrics registry that writes the Prometheus text format. Counters and histograms live in memory per process. */
const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const esc = (v: string) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
const labelStr = (l: Record<string, string>) => { const e = Object.entries(l); return e.length ? `{${e.map(([k, v]) => `${k}="${esc(v)}"`).join(',')}}` : ''; };

export class Metrics {
  private counters = new Map<string, { help: string; values: Map<string, number> }>();
  private hists = new Map<string, { help: string; series: Map<string, { counts: number[]; sum: number; n: number }> }>();
  inc(name: string, help: string, labels: Record<string, string> = {}, by = 1): void {
    const c = this.counters.get(name) ?? { help, values: new Map() }; this.counters.set(name, c);
    const k = labelStr(labels); c.values.set(k, (c.values.get(k) ?? 0) + by);
  }
  observe(name: string, help: string, seconds: number, labels: Record<string, string> = {}): void {
    const h = this.hists.get(name) ?? { help, series: new Map() }; this.hists.set(name, h);
    const k = labelStr(labels); const s = h.series.get(k) ?? { counts: new Array(BUCKETS.length).fill(0) as number[], sum: 0, n: 0 }; h.series.set(k, s);
    BUCKETS.forEach((b, i) => { if (seconds <= b) s.counts[i] = (s.counts[i] ?? 0) + 1; }); s.sum += seconds; s.n += 1;
  }
  render(): string {
    const out: string[] = [];
    for (const [name, c] of this.counters) { out.push(`# HELP ${name} ${c.help}`, `# TYPE ${name} counter`); for (const [k, v] of c.values) out.push(`${name}${k} ${v}`); }
    for (const [name, h] of this.hists) {
      out.push(`# HELP ${name} ${h.help}`, `# TYPE ${name} histogram`);
      for (const [k, s] of h.series) {
        const base = k ? k.slice(1, -1) + ',' : '';
        BUCKETS.forEach((b, i) => out.push(`${name}_bucket{${base}le="${b}"} ${s.counts[i]}`));
        out.push(`${name}_bucket{${base}le="+Inf"} ${s.n}`, `${name}_sum${k} ${s.sum}`, `${name}_count${k} ${s.n}`);
      }
    }
    return out.join('\n') + '\n';
  }
}
export const metrics = new Metrics();

/** Times an external call and records its outcome. A thrown error counts as 'error', which for money movement means "unknown", never "failed". */
export async function observed<T>(op: string, fn: () => Promise<T>): Promise<T> {
  const t0 = process.hrtime.bigint();
  try { const r = await fn(); metrics.inc('mnada_adapter_calls_total', 'Calls to partner adapters, by operation and outcome', { op, outcome: 'ok' }); return r; }
  catch (e) { metrics.inc('mnada_adapter_calls_total', 'Calls to partner adapters, by operation and outcome', { op, outcome: 'error' }); throw e; }
  finally { metrics.observe('mnada_adapter_call_seconds', 'Partner adapter call duration', Number(process.hrtime.bigint() - t0) / 1e9, { op }); }
}

/** Gauges read from the database at scrape time: what is waiting, how old it is, and whether the safeguards are healthy. */
export async function renderDatabaseGauges(db: Db, now: Date = new Date()): Promise<string> {
  const out: string[] = [];
  const gauge = (name: string, help: string, rows: Array<{ labels?: Record<string, string>; value: number }>) => {
    out.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`);
    for (const r of rows) out.push(`${name}${labelStr(r.labels ?? {})} ${r.value}`);
  };
  const q = async <T extends Record<string, unknown>>(sql: string, p: unknown[] = []) => (await db.query<T>(sql, p)).rows;
  const age = (d: Date | null) => (d ? Math.max(0, (now.getTime() - d.getTime()) / 1000) : 0);

  gauge('mnada_payments', 'Payments by state', (await q<{ state: string; n: number }>('SELECT state, count(*)::int AS n FROM payment GROUP BY state')).map((r) => ({ labels: { state: r.state }, value: r.n })));
  gauge('mnada_payment_oldest_in_state_seconds', 'Age of the longest-waiting payment in each unfinished state', (await q<{ state: string; at: Date }>("SELECT state, min(updated_at) AS at FROM payment WHERE state NOT IN ('DRAFT','PAID','RECONCILED','REJECTED','REFUNDED','EXPIRED') GROUP BY state")).map((r) => ({ labels: { state: r.state }, value: age(r.at) })));
  const ob = (await q<{ pending: number; dead: number; oldest: Date | null }>('SELECT count(*) FILTER (WHERE processed_at IS NULL AND dead_at IS NULL)::int AS pending, count(*) FILTER (WHERE dead_at IS NOT NULL AND processed_at IS NULL)::int AS dead, min(available_at) FILTER (WHERE processed_at IS NULL AND dead_at IS NULL) AS oldest FROM outbox'))[0]!;
  gauge('mnada_outbox_pending', 'Messages waiting for the worker', [{ value: ob.pending }]);
  gauge('mnada_outbox_dead', 'Messages that gave up after repeated failures', [{ value: ob.dead }]);
  gauge('mnada_outbox_oldest_pending_seconds', 'Age of the oldest waiting message', [{ value: age(ob.oldest) }]);
  const wh = (await q<{ n: number; oldest: Date | null }>('SELECT count(*)::int AS n, min(received_at) AS oldest FROM webhook_event WHERE processed_at IS NULL'))[0]!;
  gauge('mnada_webhooks_unprocessed', 'Partner webhooks received but not yet applied', [{ value: wh.n }]);
  gauge('mnada_webhooks_oldest_unprocessed_seconds', 'Age of the oldest unapplied webhook', [{ value: age(wh.oldest) }]);
  gauge('mnada_exceptions_open', 'Open exceptions by kind', (await q<{ kind: string; n: number }>('SELECT kind, count(*)::int AS n FROM ops_exception WHERE resolved_at IS NULL GROUP BY kind')).map((r) => ({ labels: { kind: r.kind }, value: r.n })));
  gauge('mnada_pool_available', 'Liquidity at each partner, in minor units, after active reservations', (await q<{ p: string; c: string; v: string }>("SELECT p.partner_ref AS p, p.currency AS c, (lb.balance - COALESCE((SELECT sum(r.amount) FROM reservation r WHERE r.pool_id = p.id AND r.state = 'active'), 0))::text AS v FROM pool_account p JOIN ledger_balance lb ON lb.account_id = p.ledger_account_id")).map((r) => ({ labels: { partner: r.p, currency: r.c.trim() }, value: Number(r.v) })));
  gauge('mnada_pool_minimum', 'Configured minimum level of each pool', (await q<{ p: string; c: string; v: string }>('SELECT partner_ref AS p, currency AS c, minimum_level::text AS v FROM pool_account')).map((r) => ({ labels: { partner: r.p, currency: r.c.trim() }, value: Number(r.v) })));
  gauge('mnada_netting_batches', 'Netting batches by state', (await q<{ state: string; n: number }>('SELECT state, count(*)::int AS n FROM netting_batch GROUP BY state')).map((r) => ({ labels: { state: r.state }, value: r.n })));
  gauge('mnada_partner_transfers', 'Partner transfers by kind and state', (await q<{ kind: string; state: string; n: number }>('SELECT kind, state, count(*)::int AS n FROM rail_transfer GROUP BY kind, state')).map((r) => ({ labels: { kind: r.kind, state: r.state }, value: r.n })));
  gauge('mnada_partner_licence_days_left', 'Days until each partner licence expires', (await q<{ k: string; d: number }>('SELECT adapter_key AS k, (licence_expiry - $1::date)::int AS d FROM partner', [now])).map((r) => ({ labels: { partner: r.k }, value: r.d })));
  gauge('mnada_last_reconciliation_age_seconds', 'Time since each partner was last reconciled', (await q<{ k: string; at: Date }>('SELECT adapter_key AS k, max(created_at) AS at FROM statement_import GROUP BY adapter_key')).map((r) => ({ labels: { partner: r.k }, value: age(r.at) })));
  const integ = (await q<{ ok: boolean; at: Date }>('SELECT ok, at FROM integrity_run ORDER BY at DESC LIMIT 1'))[0];
  gauge('mnada_integrity_last_ok', '1 if the latest integrity check passed, 0 if it failed (absent if never run)', integ ? [{ value: integ.ok ? 1 : 0 }] : []);
  gauge('mnada_integrity_last_run_age_seconds', 'Time since the integrity check last ran', integ ? [{ value: age(integ.at) }] : []);
  gauge('mnada_alerts_active', 'Active alerts by severity', (await q<{ s: string; n: number }>('SELECT severity AS s, count(*)::int AS n FROM alert_event WHERE resolved_at IS NULL GROUP BY severity')).map((r) => ({ labels: { severity: r.s }, value: r.n })));
  return out.join('\n') + '\n';
}
