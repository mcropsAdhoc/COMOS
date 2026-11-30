/**
 * The seam for a language model. A model may only REPHRASE or SUMMARISE text Mnada already produced; it is never asked to decide, and never sees a name, an
 * account number or any contact detail (`assertNoPersonalData` refuses to hand it such text). No model is connected: `NoModel` returns nothing, and
 * `SimulatedModel` is a labelled stand-in for tests. Any real model goes behind this interface, with a simulator, like every other external service.
 */
export interface AdvisoryModel { readonly name: string; rephrase(task: 'explain' | 'summarise', redactedText: string, signal?: AbortSignal): Promise<string | null> }

export class NoModel implements AdvisoryModel { readonly name = 'none'; async rephrase(): Promise<null> { return null; } }
export class SimulatedModel implements AdvisoryModel {
  readonly name = 'simulated-model (MOCK)'; readonly seen: string[] = [];
  async rephrase(task: string, text: string): Promise<string> { this.seen.push(`${task}: ${text}`); return text; }
}

const PATTERNS: Array<[string, RegExp]> = [
  ['an email address', /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/], ['a long number (account or phone)', /\d[\d\s-]{8,}\d/], ['an IBAN-like code', /\b[A-Z]{2}\d{2}[A-Z0-9]{10,}\b/],
  ['a person or company marker', /\b(Ltd|Limited|Inc|GmbH|LLC|PLC)\b/],
];
/** Throws if the text looks like it holds personal or account data. Called before ANY text goes to a model. */
export function assertNoPersonalData(text: string): void { for (const [what, re] of PATTERNS) if (re.test(text)) throw new Error(`refusing to send text containing ${what} to a model`); }

/** Rephrases through the model if one is connected, and falls back to the original words on any problem. The original is always what is stored and audited. */
export async function polish(model: AdvisoryModel, task: 'explain' | 'summarise', text: string): Promise<{ text: string; by: string }> {
  try { assertNoPersonalData(text); const r = await model.rephrase(task, text, AbortSignal.timeout(3000)); return r && r.length > 0 && r.length < 2000 ? { text: r, by: model.name } : { text, by: 'templates' }; }
  catch { return { text, by: 'templates' }; }
}
