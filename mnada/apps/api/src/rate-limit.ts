/**
 * A token bucket per key. In memory and per process: it protects each instance from a runaway client, but it is not a
 * cluster-wide quota. Behind several instances the effective limit is the limit times the instance count; a shared store is
 * the next step if a hard global quota is needed.
 */
export interface Decision { allowed: boolean; remaining: number; retryAfterSeconds: number; limit: number }

export class RateLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>();
  constructor(private readonly perMinute: number, private readonly now: () => number = Date.now, private readonly maxKeys = 50_000) {
    if (!Number.isInteger(perMinute) || perMinute < 1) throw new Error('rate limit must be a positive whole number per minute');
  }

  take(key: string): Decision {
    const t = this.now(); const refillPerMs = this.perMinute / 60_000;
    const b = this.buckets.get(key) ?? { tokens: this.perMinute, at: t };
    b.tokens = Math.min(this.perMinute, b.tokens + (t - b.at) * refillPerMs); b.at = t;
    const allowed = b.tokens >= 1;
    if (allowed) b.tokens -= 1;
    this.buckets.set(key, b);
    if (this.buckets.size > this.maxKeys) this.prune(t);
    const retry = allowed ? 0 : Math.ceil((1 - b.tokens) / refillPerMs / 1000);
    return { allowed, remaining: Math.floor(b.tokens), retryAfterSeconds: retry, limit: this.perMinute };
  }

  /** Forget buckets that have been idle long enough to be full again, so a flood of distinct keys cannot grow memory without bound. */
  private prune(t: number): void {
    for (const [k, b] of this.buckets) if (t - b.at > 120_000) this.buckets.delete(k);
    if (this.buckets.size > this.maxKeys) { // still too many live keys: drop the oldest half rather than grow
      const keys = [...this.buckets.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, Math.floor(this.maxKeys / 2));
      for (const [k] of keys) this.buckets.delete(k);
    }
  }
  get size(): number { return this.buckets.size; }
}
