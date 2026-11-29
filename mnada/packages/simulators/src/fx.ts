import type { FxRate, FxRateProvider } from '@mnada/adapters';
import type { CurrencyCode } from '@mnada/shared';

/** FX simulator: fixed decimal-string rates, scriptable staleness, outages and sharp moves. */
export class FxRateSimulator implements FxRateProvider {
  readonly name = 'fx-simulator';
  private rates = new Map<string, string>([
    ['UGX>KES', '0.0345'], ['KES>UGX', '28.9'], ['UGX>RWF', '0.37'], ['RWF>UGX', '2.7'],
    ['KES>TZS', '20.1'], ['TZS>KES', '0.049'],
  ]);
  private stale = false;
  private down = false;
  calls = 0;
  clock: () => Date = () => new Date();

  setRate(from: CurrencyCode, to: CurrencyCode, rate: string): void { this.rates.set(`${from}>${to}`, rate); }
  setStale(v: boolean): void { this.stale = v; }
  setDown(v: boolean): void { this.down = v; }

  async getRate(pair: { from: CurrencyCode; to: CurrencyCode }): Promise<FxRate> {
    this.calls++;
    if (this.down) throw new Error('fx provider unavailable (simulated)');
    const rate = this.rates.get(`${pair.from}>${pair.to}`);
    if (!rate) throw new Error(`no simulated rate for ${pair.from}>${pair.to}`);
    const now = this.clock();
    return { rate, asOf: this.stale ? new Date(now.getTime() - 3_600_000) : now, source: this.name };
  }
}
