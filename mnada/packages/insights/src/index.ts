/**
 * Advisory intelligence for Mnada (decision 0019). Everything here is ADVISORY: it explains, ranks, forecasts and flags for a person. It never approves,
 * releases, clears, holds, pays or changes any state (plan §9), and it has no way to: this package imports nothing that can. Every output carries the inputs
 * it used and the reasons for it. All arithmetic on money is integer; no floating point touches an amount.
 */
export * from './monitoring.js';
export * from './explain.js';
export * from './triage.js';
export * from './forecast.js';
export * from './model.js';
export * from './quality.js';
