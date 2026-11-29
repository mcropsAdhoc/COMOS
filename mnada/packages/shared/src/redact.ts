/** Keys whose values must never reach logs or audit payloads. */
const SENSITIVE = /account|iban|swift|bic|msisdn|phone|email|token|secret|password|authorization|document|passport|national_?id|(^|_)tin($|_)/i;

export const REDACTED = '[redacted]';

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 10) return REDACTED;
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE.test(k) ? REDACTED : redact(v, depth + 1);
    }
    return out;
  }
  return value;
}
