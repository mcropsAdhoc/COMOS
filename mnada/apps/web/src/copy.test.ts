import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// R7: no interface text calls Mnada a bank, wallet or licensed provider. The portal can say what Mnada IS NOT, and that
// payments are handled by licensed PARTNERS, but it must never describe Mnada itself that way.
const FORBIDDEN: Array<[RegExp, string]> = [
  [/\bmnada\s+(is|as|are)\s+(a|an|your)?\s*(bank|wallet|licensed|regulated|payment institution|money transmitter)/i, 'Mnada described as a bank, wallet or licensed provider'],
  [/\bmnada\s+(bank|wallet|account|balance)\b/i, 'Mnada bank/wallet/account/balance'],
  [/\b(your|our)\s+(mnada\s+)?(wallet|balance)\b/i, 'a wallet or balance held by Mnada'],
  [/\bwe\s+(are|re)\s+(a\s+)?(licensed|regulated)\b/i, 'we are licensed'],
  [/\bwe\s+(hold|keep|store)\s+your\s+(money|funds)\b/i, 'we hold your money'],
  [/\bdeposit\s+(into|with)\s+(your\s+)?mnada\b/i, 'deposit with Mnada'],
];
export const textOf = (s: string) => s;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => { const p = join(dir, f); return statSync(p).isDirectory() ? files(p) : /\.(tsx?|css)$/.test(f) && !f.endsWith('.test.ts') ? [p] : []; });
}

describe('R7: interface copy', () => {
  const root = new URL('.', import.meta.url).pathname;
  const sources = files(root).map((f) => ({ f, text: readFileSync(f, 'utf8') }));
  it('has sources to check', () => expect(sources.length).toBeGreaterThan(20));
  it.each(FORBIDDEN)('never contains: %s', (re, what) => {
    for (const { f, text } of sources) expect(text.match(re), `${what} in ${f}`).toBeNull();
  });
  it('says plainly that Mnada does not hold the money, on every page (the footer is in the shared shell)', () => {
    const shell = readFileSync(join(root, 'components/shell.tsx'), 'utf8');
    expect(shell).toMatch(/Mnada does not hold your money/);
    expect(shell).toMatch(/licensed partners/);
  });
});
