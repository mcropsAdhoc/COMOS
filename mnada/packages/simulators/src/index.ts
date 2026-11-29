import type { ScreeningProvider, ScreeningRequest, ScreeningResponse } from '@mnada/adapters';

export class SimulatedTimeoutError extends Error {
  constructor() { super('screening provider timed out (simulated)'); this.name = 'SimulatedTimeoutError'; }
}

/**
 * Screening simulator. Behaviour is driven by markers in the subject name so tests can script outcomes:
 * [SANCTIONED] -> hit, [REVIEW] -> review, [TIMEOUT] -> throws, [ERROR] -> throws, otherwise clear.
 * `forceNext` overrides the next call (e.g. a match that appears after funding).
 */
export class ScreeningSimulator implements ScreeningProvider {
  readonly name = 'simulator';
  private calls = 0;
  private forced: Array<ScreeningResponse['outcome'] | 'timeout' | 'error'> = [];

  forceNext(...outcomes: Array<ScreeningResponse['outcome'] | 'timeout' | 'error'>): void { this.forced.push(...outcomes); }
  get callCount(): number { return this.calls; }

  async screen(req: ScreeningRequest): Promise<ScreeningResponse> {
    this.calls++;
    const providerRef = `sim-${this.calls}`;
    const forced = this.forced.shift();
    if (forced === 'timeout') throw new SimulatedTimeoutError();
    if (forced === 'error') throw new Error('screening provider error (simulated)');
    if (forced) return { outcome: forced, reasons: [`forced:${forced}`], providerRef };
    if (req.name.includes('[TIMEOUT]')) throw new SimulatedTimeoutError();
    if (req.name.includes('[ERROR]')) throw new Error('screening provider error (simulated)');
    if (req.name.includes('[SANCTIONED]')) return { outcome: 'hit', reasons: ['simulated list match'], providerRef };
    if (req.name.includes('[REVIEW]')) return { outcome: 'review', reasons: ['simulated partial name match'], providerRef };
    return { outcome: 'clear', reasons: [], providerRef };
  }
}

export * from './fx.js';
export * from './partner.js';
export * from './http-server.js';
export * from './mock-host.js';
