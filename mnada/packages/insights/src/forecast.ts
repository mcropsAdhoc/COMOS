export interface DayFlow { day: string; ugke: bigint; keug: bigint }       // both in a common reference value (KES minor units): what each direction needed to settle that day
export interface Forecast { nextUgke: bigint; nextKeug: bigint; expectedOffsetBps: number; expectedResidual: bigint; creditor: 'KE' | 'UG' | null; days: number; backtest: { mapeBps: number | null; folds: number }; usable: boolean; reason: string; version: string }
export const FORECAST_VERSION = 'exp-smoothing/1';
const ALPHA_NUM = 3n; const ALPHA_DEN = 10n; const MIN_DAYS = 14;

/** Exponentially smoothed level in integer arithmetic: level' = (3*x + 7*level) / 10. */
function smooth(xs: readonly bigint[]): bigint { let l = xs[0] ?? 0n; for (const x of xs.slice(1)) l = (ALPHA_NUM * x + (ALPHA_DEN - ALPHA_NUM) * l) / ALPHA_DEN; return l; }

/**
 * Forecasts tomorrow's flow in each direction, and from it the expected offset and the residual that would have to cross the border. It states how well
 * the method did on the data it has: the mean absolute percentage error of one-day-ahead forecasts walked forward over the history (in basis points).
 * With fewer than 14 days it refuses to forecast ("not enough history") instead of guessing. A forecast is advice about preparing liquidity; it moves nothing.
 */
export function forecastFlows(history: readonly DayFlow[]): Forecast {
  const days = [...history].sort((a, b) => (a.day < b.day ? -1 : 1));
  const none = (reason: string): Forecast => ({ nextUgke: 0n, nextKeug: 0n, expectedOffsetBps: 0, expectedResidual: 0n, creditor: null, days: days.length, backtest: { mapeBps: null, folds: 0 }, usable: false, reason, version: FORECAST_VERSION });
  if (days.length < MIN_DAYS) return none(`only ${days.length} days of history; at least ${MIN_DAYS} are needed`);
  const total = (d: DayFlow) => d.ugke + d.keug;
  let errSum = 0n; let folds = 0;
  for (let i = 7; i < days.length; i++) {
    const pred = smooth(days.slice(0, i).map(total)); const actual = total(days[i]!); if (actual === 0n) continue;
    const e = pred > actual ? pred - actual : actual - pred; errSum += (e * 10_000n) / actual; folds++;
  }
  const nextUgke = smooth(days.map((d) => d.ugke)); const nextKeug = smooth(days.map((d) => d.keug));
  const big = nextUgke > nextKeug ? nextUgke : nextKeug; const small = nextUgke > nextKeug ? nextKeug : nextUgke;
  return { nextUgke, nextKeug, expectedOffsetBps: big === 0n ? 0 : Number((small * 10_000n) / big), expectedResidual: big - small, creditor: big === small ? null : nextUgke > nextKeug ? 'KE' : 'UG',
    days: days.length, backtest: { mapeBps: folds ? Number(errSum / BigInt(folds)) : null, folds }, usable: true, reason: 'ok', version: FORECAST_VERSION };
}

export interface LiquidityAdvice { level: 'ok' | 'watch' | 'act'; text: string; coverDays: number | null }
/** Compares the pool that must pay out (the creditor side) with the forecast daily need. Advice only. */
export function adviseLiquidity(f: Forecast, poolAvailableKes: bigint, minimumKes: bigint): LiquidityAdvice {
  if (!f.usable) return { level: 'watch', text: `No forecast yet: ${f.reason}.`, coverDays: null };
  const dailyOut = f.nextUgke; if (dailyOut === 0n) return { level: 'ok', text: 'No payouts are expected from the Kenya partner tomorrow.', coverDays: null };
  const cover = Number((poolAvailableKes * 100n) / dailyOut) / 100;
  const err = f.backtest.mapeBps === null ? '' : ` The method has been off by about ${(f.backtest.mapeBps / 100).toFixed(0)}% on past days.`;
  if (poolAvailableKes - dailyOut < minimumKes) return { level: 'act', text: `Tomorrow's expected payouts would take the Kenya pool below its minimum. Ask the partner to add liquidity before tomorrow.${err}`, coverDays: cover };
  if (cover < 2) return { level: 'watch', text: `The Kenya pool covers about ${cover.toFixed(1)} days of expected payouts.${err}`, coverDays: cover };
  return { level: 'ok', text: `The Kenya pool covers about ${cover.toFixed(1)} days of expected payouts.${err}`, coverDays: cover };
}
