import { IllegalTransitionError } from '@mnada/domain';
import { LedgerError } from '@mnada/ledger';
import { MoneyError } from '@mnada/shared';
import { ZodError } from 'zod';
import { AuthError } from './auth.js';
import { IdempotencyConflictError } from './idempotency.js';
import { InsufficientLiquidityError } from './ledger.js';
import { QuoteRefusedError } from './quotes.js';
import { LimitExceededError, MakerCheckerError, PaymentNotFoundError, PolicyDeniedError, VersionConflictError } from './payments.js';

export interface ApiError { status: number; code: string; message: string; details?: unknown }

/** One error format everywhere: { error: { code, message, details? } }. Internal detail never leaks. */
export function toApiError(err: unknown): ApiError {
  if (err instanceof AuthError) return { status: err.status, code: err.status === 401 ? 'unauthenticated' : 'forbidden', message: err.message };
  if (err instanceof ZodError) return { status: 400, code: 'validation_failed', message: 'request validation failed', details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) };
  if (err instanceof PolicyDeniedError) return { status: 422, code: 'policy_denied', message: 'policy does not allow this payment', details: { reasons: err.decision.reasons, policyVersion: err.decision.policyVersion } };
  if (err instanceof PaymentNotFoundError) return { status: 404, code: 'not_found', message: 'not found' };
  if (err instanceof MakerCheckerError) return { status: 403, code: 'maker_checker', message: err.message };
  if (err instanceof LimitExceededError) return { status: 422, code: 'limit_exceeded', message: err.message };
  if (err instanceof IllegalTransitionError) return { status: 409, code: 'illegal_transition', message: err.message };
  if (err instanceof VersionConflictError || err instanceof IdempotencyConflictError) return { status: 409, code: 'conflict', message: err.message };
  if (err instanceof QuoteRefusedError) {
    // A refused quote is a normal answer (no rate, stale rate, short liquidity), not a fault: say why, and tell clients to retry where it may pass.
    const transient = err.code === 'fx_unavailable' || err.code === 'fx_stale' || err.code === 'liquidity_short';
    return { status: transient ? 503 : 422, code: 'quote_refused', message: err.message, details: { reason: err.code } };
  }
  if (err instanceof InsufficientLiquidityError) return { status: 422, code: 'insufficient_liquidity', message: err.message };
  if (err instanceof MoneyError || err instanceof LedgerError) return { status: 400, code: 'bad_request', message: err.message };
  const pgCode = (err as { code?: unknown }).code;
  if (pgCode === '42501') return { status: 403, code: 'forbidden', message: 'not permitted' };
  if (pgCode === '23514' || pgCode === '23503') return { status: 422, code: 'rule_violation', message: err instanceof Error ? err.message : 'rule violation' };
  if (pgCode === '23505') return { status: 409, code: 'conflict', message: 'already exists' };
  const status = (err as { statusCode?: unknown }).statusCode;
  if (typeof status === 'number' && status < 500) return { status, code: 'bad_request', message: err instanceof Error ? err.message : 'bad request' };
  return { status: 500, code: 'internal', message: 'internal error' };
}
