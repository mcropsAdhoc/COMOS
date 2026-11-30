export interface OpenException { id: string; kind: string; details: Record<string, unknown>; createdAt: Date; paymentId?: string | null }
export interface ResolvedException { id: string; kind: string; details: Record<string, unknown>; resolution: string }
export interface Triage { id: string; priority: number; factors: string[]; runbook: string; similar: Array<{ id: string; similarity: number; resolution: string }>; suggestion: string; version: string }
export const TRIAGE_VERSION = 'rules+tfidf/1';

const RUNBOOK: Record<string, string> = {
  payout_amount_mismatch: 'docs/runbooks/unknown-payout.md', residual_amount_mismatch: 'docs/runbooks/netting.md', statement_amount_mismatch: 'docs/runbooks/reconciliation-break.md',
  unknown_statement_line: 'docs/runbooks/reconciliation-break.md', missing_from_statement: 'docs/runbooks/reconciliation-break.md', position_break: 'docs/runbooks/reconciliation-break.md',
  statement_ahead_of_ledger: 'docs/runbooks/reconciliation-break.md', stablecoin_stuck: 'docs/runbooks/stablecoin.md', stablecoin_depeg_in_flight: 'docs/runbooks/stablecoin.md',
  stablecoin_failed_no_fallback: 'docs/runbooks/stablecoin.md', paid_after_attempt_ended: 'docs/runbooks/stablecoin.md', auction_no_award: 'docs/runbooks/liquidity-auction.md',
  auction_provider_unapproved: 'docs/runbooks/liquidity-auction.md', fx_moved: 'docs/runbooks/netting.md', residual_liquidity_short: 'docs/runbooks/liquidity.md', monitoring_review: 'docs/runbooks/exceptions.md',
};
/** Kinds where money or the books may be wrong: they come first. */
const MONEY = new Set(['payout_amount_mismatch', 'residual_amount_mismatch', 'statement_amount_mismatch', 'unknown_statement_line', 'missing_from_statement', 'position_break', 'paid_after_attempt_ended', 'stablecoin_stuck', 'stablecoin_depeg_in_flight', 'conflicting_event', 'netting_inconsistent']);

const tokens = (kind: string, details: Record<string, unknown>): string[] =>
  `${kind} ${Object.entries(details).filter(([, v]) => typeof v === 'string' || typeof v === 'number').map(([k, v]) => (typeof v === 'string' && /^[0-9a-f-]{20,}$/i.test(v) ? k : `${k} ${v}`)).join(' ')}`.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !/^\d+$/.test(w));
const tf = (ws: string[]) => { const m = new Map<string, number>(); for (const w of ws) m.set(w, (m.get(w) ?? 0) + 1); return m; };

/**
 * Ranks open exceptions and, for each, shows the closest PAST exceptions with what was decided, and the runbook that applies. It suggests; a person decides
 * and closes (an exception is closed only by a named person with a written decision). Similarity is TF-IDF cosine over the kind and the non-identifying
 * fields; ids and long hashes are ignored.
 */
export function triageExceptions(open: readonly OpenException[], resolved: readonly ResolvedException[], now: Date): Triage[] {
  const docs = resolved.map((r) => ({ r, v: tf(tokens(r.kind, r.details)) })); const N = docs.length + 1;
  const df = new Map<string, number>(); for (const d of docs) for (const w of d.v.keys()) df.set(w, (df.get(w) ?? 0) + 1);
  const idf = (w: string) => Math.log((N + 1) / ((df.get(w) ?? 0) + 1)) + 1;
  const vec = (m: Map<string, number>) => { const o = new Map<string, number>(); let n = 0; for (const [w, c] of m) { const x = c * idf(w); o.set(w, x); n += x * x; } return { o, n: Math.sqrt(n) || 1 }; };
  const dv = docs.map((d) => ({ ...d, vec: vec(d.v) }));
  return open.map((e): Triage => {
    const q = vec(tf(tokens(e.kind, e.details)));
    const sims = dv.filter((d) => d.r.kind === e.kind).map((d) => { let dot = 0; for (const [w, x] of q.o) dot += x * (d.vec.o.get(w) ?? 0); return { id: d.r.id, similarity: Math.round((dot / (q.n * d.vec.n)) * 100) / 100, resolution: d.r.resolution }; })
      .filter((s) => s.similarity >= 0.4).sort((a, b) => b.similarity - a.similarity).slice(0, 3);
    const ageH = (now.getTime() - e.createdAt.getTime()) / 3_600_000; const factors: string[] = []; let p = 20;
    if (MONEY.has(e.kind)) { p += 45; factors.push('money or the books may be wrong'); }
    if (e.kind === 'monitoring_review') { p += 15; factors.push('flagged for review, not blocked'); }
    if (ageH >= 24) { p += 20; factors.push(`open ${Math.floor(ageH / 24)} day(s)`); } else if (ageH >= 4) { p += 8; factors.push(`open ${Math.floor(ageH)} hours`); }
    if (e.paymentId) { p += 5; factors.push('a customer payment is waiting on it'); }
    const amt = e.details.amount ?? e.details.difference; if (typeof amt === 'string' && /^\d{9,}$/.test(amt.replace(/^-/, ''))) { p += 5; factors.push('a large amount'); }
    const runbook = RUNBOOK[e.kind] ?? 'docs/runbooks/exceptions.md';
    const suggestion = sims[0] ? `Similar earlier case (${Math.round(sims[0].similarity * 100)}% alike) was closed with: "${sims[0].resolution}". Check this one is really the same before using it. Runbook: ${runbook}.` : `No similar earlier case. Follow ${runbook}.`;
    return { id: e.id, priority: Math.min(100, p), factors, runbook, similar: sims, suggestion, version: TRIAGE_VERSION };
  }).sort((a, b) => b.priority - a.priority || (a.id < b.id ? -1 : 1));
}
