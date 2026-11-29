/**
 * Adapter interfaces (plan §7). Every external call goes through one of these, each with a simulator.
 * No real provider API is assumed here: real integrations wait for partner specifications and sandbox access.
 */
export type ScreeningOutcome = 'clear' | 'review' | 'hit' | 'unknown';

export interface ScreeningRequest {
  subjectType: 'organisation' | 'beneficiary';
  subjectId: string;
  name: string;
  country: string;
}
export interface ScreeningResponse {
  outcome: ScreeningOutcome;
  reasons: string[];
  providerRef: string;
}
export interface ScreeningProvider {
  readonly name: string;
  /** A thrown error or timeout means "unknown": callers must treat it as not clear. */
  screen(req: ScreeningRequest, signal?: AbortSignal): Promise<ScreeningResponse>;
}
