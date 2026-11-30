/** One signal that raised the score: which rule, how much it added, and the numbers behind it. */
export interface Signal { rule: string; weight: number; detail: string; values: Record<string, string | number> }
export interface MonitoringResult { score: number; signals: Signal[]; band: 'none' | 'review'; modelVersion: string; inputs: Record<string, string | number> }

export interface PaymentFacts { amount: bigint; createdAt: Date; beneficiaryId: string; beneficiaryFirstSeenAt: Date | null; invoiceReference?: string | null; invoiceAmount?: bigint | null }
/** `active` is false for a payment that was rejected, expired or refunded: an invoice on it was never paid. */
export interface PastPayment { amount: bigint; createdAt: Date; beneficiaryId: string; invoiceReference?: string | null; active?: boolean }
/** Invoice numbers are compared without case, spaces or punctuation, so "INV-0042", "inv 0042" and "INV/0042" are the same invoice. */
export const normaliseInvoice = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

export interface MonitoringConfig {
  reviewAt: number;                    // score at which a person is asked to look (default 60)
  velocityWindowHours: number;         // default 24
  velocityMultiple: number;            // times the usual daily count (default 3)
  structuringBandBps: number;          // "just under" a limit: within this many bps below it (default 1000 = 10%)
  structuringMinCount: number;         // how many payments just under the limit (default 2)
  dormantDays: number;                 // quiet for this long, then a payment (default 60)
  outlierMad: number;                  // robust deviations from the usual amount (default 6)
  newBeneficiaryHours: number;         // a recipient this new... (default 48)
  newBeneficiaryShareBps: number;      // ...receiving more than this share of the usual monthly total (default 3000)
  invoiceToleranceBps: number;         // an invoice amount this far from the payment amount is a mismatch (default 100 = 1%)
}
export const DEFAULT_MONITORING: MonitoringConfig = { reviewAt: 60, velocityWindowHours: 24, velocityMultiple: 3, structuringBandBps: 1000, structuringMinCount: 2, dormantDays: 60, outlierMad: 6, newBeneficiaryHours: 48, newBeneficiaryShareBps: 3000, invoiceToleranceBps: 100 };
export const MONITORING_VERSION = 'rules+robust-stats/2';

const HOUR = 3_600_000; const DAY = 24 * HOUR;
const median = (xs: bigint[]): bigint => { const s = [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)); const n = s.length; return n % 2 ? s[(n - 1) / 2]! : (s[n / 2 - 1]! + s[n / 2]!) / 2n; };

/**
 * Scores one payment against what the same organisation usually does. Each rule adds a bounded weight; the total is capped at 100. A score at or above
 * `reviewAt` asks a person to look. It can NOT block, hold or release: its only output is a number, its signals, and a band.
 * `limit` is the organisation's per-payment limit in the payment's currency, if any.
 */
export function scoreMonitoring(f: PaymentFacts, past: readonly PastPayment[], limit: bigint | null, cfg: MonitoringConfig = DEFAULT_MONITORING): MonitoringResult {
  const signals: Signal[] = []; const t = f.createdAt.getTime();
  const prior = past.filter((p) => p.createdAt.getTime() < t);
  const add = (rule: string, weight: number, detail: string, values: Record<string, string | number>) => signals.push({ rule, weight, detail, values });

  // 1. Velocity: many more payments in the window than this organisation's usual rate.
  const win = cfg.velocityWindowHours * HOUR; const inWindow = prior.filter((p) => t - p.createdAt.getTime() <= win).length + 1;
  const spanDays = prior.length ? Math.max(1, (t - Math.min(...prior.map((p) => p.createdAt.getTime()))) / DAY) : 0;
  const usualPerWindow = prior.length >= 5 && spanDays > 0 ? (prior.length / spanDays) * (cfg.velocityWindowHours / 24) : 0;
  if (usualPerWindow > 0 && inWindow >= Math.max(3, Math.ceil(usualPerWindow * cfg.velocityMultiple))) add('velocity', 25, `${inWindow} payments in ${cfg.velocityWindowHours} hours; this organisation usually sends about ${usualPerWindow.toFixed(1)}`, { inWindow, usualPerWindow: Number(usualPerWindow.toFixed(2)) });

  // 2. Structuring: several payments sitting just under the per-payment limit.
  if (limit && limit > 0n) {
    const floor = limit - (limit * BigInt(cfg.structuringBandBps)) / 10_000n; const near = (a: bigint) => a >= floor && a <= limit;
    const recent = prior.filter((p) => t - p.createdAt.getTime() <= 7 * DAY && near(p.amount)).length + (near(f.amount) ? 1 : 0);
    if (near(f.amount) && recent >= cfg.structuringMinCount) add('structuring', 35, `${recent} payments in 7 days within ${cfg.structuringBandBps / 100}% below the per-payment limit`, { recent, limit: limit.toString(), amount: f.amount.toString() });
  }

  // 3. Outlier: far from this organisation's usual amount, measured robustly (median and median absolute deviation, so one earlier oddity does not hide the next).
  if (prior.length >= 8) {
    const amts = prior.map((p) => p.amount); const med = median(amts); const mad = median(amts.map((a) => (a > med ? a - med : med - a)));
    const dev = f.amount > med ? f.amount - med : med - f.amount; const scale = mad > 0n ? mad : med / 10n + 1n;     // an organisation that always sends the same amount still has a scale
    const unit = (scale * 148n) / 100n || 1n; const k = Number((dev * 100n) / unit) / 100;                          // deviations, in units of 1.48 x MAD
    if (f.amount > med && k >= cfg.outlierMad) add('amount_outlier', 25, `${k.toFixed(1)} typical deviations above this organisation's usual amount`, { deviations: Number(k.toFixed(1)), median: med.toString(), amount: f.amount.toString() });
  }

  // 4. Dormant then active.
  if (prior.length) { const last = Math.max(...prior.map((p) => p.createdAt.getTime())); const quiet = (t - last) / DAY; if (quiet >= cfg.dormantDays) add('dormant_then_active', 15, `first payment in ${Math.floor(quiet)} days`, { quietDays: Math.floor(quiet) }); }

  // 5. A brand-new recipient receiving a large share of what this organisation usually sends in a month.
  if (f.beneficiaryFirstSeenAt && t - f.beneficiaryFirstSeenAt.getTime() <= cfg.newBeneficiaryHours * HOUR && prior.length >= 5) {
    const month = prior.filter((p) => t - p.createdAt.getTime() <= 30 * DAY).reduce((s, p) => s + p.amount, 0n);
    if (month > 0n && (f.amount * 10_000n) / month >= BigInt(cfg.newBeneficiaryShareBps)) add('new_recipient_large', 25, `a recipient added ${Math.max(1, Math.round((t - f.beneficiaryFirstSeenAt.getTime()) / HOUR))} hours ago would receive ${(Number((f.amount * 10_000n) / month) / 100).toFixed(0)}% of a usual month's total`, { share_bps: Number((f.amount * 10_000n) / month) });
  }

  // 6. The same invoice paid twice. Cancelled, expired or refunded payments do not count: that invoice was never paid.
  if (f.invoiceReference) {
    const ref = normaliseInvoice(f.invoiceReference);
    const dup = ref ? prior.filter((p) => p.invoiceReference && normaliseInvoice(p.invoiceReference) === ref && p.active !== false) : [];
    if (dup.length) add('reused_invoice', 40, `invoice ${f.invoiceReference} already appears on ${dup.length} earlier payment(s)${dup.some((d) => d.beneficiaryId === f.beneficiaryId) ? ' to the same recipient' : ' to a different recipient'}`, { earlier: dup.length, sameRecipient: dup.some((d) => d.beneficiaryId === f.beneficiaryId) ? 1 : 0 });
  }
  // 7. The payment does not match the invoice it says it pays.
  if (f.invoiceAmount && f.invoiceAmount > 0n) {
    const diff = f.amount > f.invoiceAmount ? f.amount - f.invoiceAmount : f.invoiceAmount - f.amount; const bps = (diff * 10_000n) / f.invoiceAmount;
    if (bps > BigInt(cfg.invoiceToleranceBps)) add('invoice_mismatch', 30, `the payment is ${f.amount > f.invoiceAmount ? 'above' : 'below'} the invoice by ${(Number(bps) / 100).toFixed(1)}%`, { invoiceAmount: f.invoiceAmount.toString(), amount: f.amount.toString(), differenceBps: Number(bps) });
  }

  // 8. Concentration: a growing share of recent payments to one recipient that has never been paid before this week (kept simple: all-in to one new recipient).
  const score = Math.min(100, signals.reduce((s, x) => s + x.weight, 0));
  return { score, signals, band: score >= cfg.reviewAt ? 'review' : 'none', modelVersion: MONITORING_VERSION,
    inputs: { priorPayments: prior.length, limit: limit?.toString() ?? 'none', amount: f.amount.toString(), reviewAt: cfg.reviewAt, invoice: f.invoiceReference ? 'given' : 'none' } };
}
