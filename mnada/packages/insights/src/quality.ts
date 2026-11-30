/**
 * Closing the loop: a person reviewed a flag and said whether it was useful. From those verdicts this measures how good the flags are, and suggests (never
 * applies) a threshold. Two honest limits are built in. (1) Only flagged payments get reviewed, so a miss can never be seen from verdicts alone; a small
 * random AUDIT SAMPLE of payments that were not flagged is reviewed too, which is the only way to estimate what is being missed. (2) With few verdicts the
 * answer is "not enough yet", not a number.
 */
export interface Labelled { score: number; rules: string[]; verdict: 'useful' | 'not_useful'; sampled: boolean }
export interface RuleQuality { rule: string; reviewed: number; useful: number; precisionPct: number | null }
export interface Quality {
  version: string; minSample: number; flaggedReviewed: number; flaggedUseful: number; precisionPct: number | null; precisionInterval: [number, number] | null;
  byRule: RuleQuality[]; auditReviewed: number; auditUseful: number; missRatePct: number | null; missInterval: [number, number] | null;
  recommendation: { reviewAt: number | null; why: string }; enough: boolean;
}
export const QUALITY_VERSION = 'verdicts/1';
export const MIN_VERDICTS = 20;

/** Wilson 95% interval, in percent. Statistics, not money. */
function wilson(k: number, n: number): [number, number] | null {
  if (n === 0) return null; const z = 1.96; const p = k / n; const d = 1 + (z * z) / n; const c = p + (z * z) / (2 * n); const m = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [Math.max(0, Math.round(((c - m) / d) * 1000) / 10), Math.min(100, Math.round(((c + m) / d) * 1000) / 10)];
}
const pct = (k: number, n: number): number | null => (n === 0 ? null : Math.round((k / n) * 1000) / 10);

export function measureQuality(rows: readonly Labelled[], reviewAt: number, targetPrecisionPct = 70): Quality {
  const flagged = rows.filter((r) => !r.sampled); const audit = rows.filter((r) => r.sampled);
  const fu = flagged.filter((r) => r.verdict === 'useful').length; const au = audit.filter((r) => r.verdict === 'useful').length;
  const rules = new Map<string, { n: number; u: number }>();
  for (const r of flagged) for (const rule of new Set(r.rules)) { const x = rules.get(rule) ?? { n: 0, u: 0 }; x.n++; if (r.verdict === 'useful') x.u++; rules.set(rule, x); }
  const byRule = [...rules].map(([rule, x]): RuleQuality => ({ rule, reviewed: x.n, useful: x.u, precisionPct: pct(x.u, x.n) })).sort((a, b) => b.reviewed - a.reviewed || (a.rule < b.rule ? -1 : 1));
  const enough = flagged.length >= MIN_VERDICTS;
  // The lowest score at which flags would have reached the target precision on what was actually reviewed (at least 10 reviewed at or above it).
  let rec: number | null = null; let why = enough ? 'No threshold reaches the target precision on the verdicts so far.' : `Only ${flagged.length} flagged payments reviewed; ${MIN_VERDICTS} are needed before suggesting a change.`;
  if (enough) for (let t = 20; t <= 95; t += 5) { const above = flagged.filter((r) => r.score >= t); if (above.length >= 10 && (above.filter((r) => r.verdict === 'useful').length * 100) / above.length >= targetPrecisionPct) { rec = t; why = t === reviewAt ? `The current threshold (${reviewAt}) already reaches ${targetPrecisionPct}% precision.` : `At ${t} the reviewed flags would have been ${pct(above.filter((r) => r.verdict === 'useful').length, above.length)}% useful (${above.length} flags). A lower threshold means more flags and more review work; a higher one means more missed cases. This is a suggestion; a person changes the setting.`; break; } }
  return { version: QUALITY_VERSION, minSample: MIN_VERDICTS, flaggedReviewed: flagged.length, flaggedUseful: fu, precisionPct: pct(fu, flagged.length), precisionInterval: wilson(fu, flagged.length), byRule,
    auditReviewed: audit.length, auditUseful: au, missRatePct: pct(au, audit.length), missInterval: wilson(au, audit.length), recommendation: { reviewAt: rec, why }, enough };
}

/** A fixed fraction of payments, chosen by a hash of the payment id so it cannot be gamed and is the same on every run. FNV-1a, 32-bit. */
export function inAuditSample(paymentId: string, rateBps: number): boolean {
  let h = 0x811c9dc5; for (let i = 0; i < paymentId.length; i++) { h ^= paymentId.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h % 10_000 < rateBps;
}
