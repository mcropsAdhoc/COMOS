/**
 * A token bucket per key. In memory and per process: it protects each instance from a runaway client, but it is not a
 * cluster-wide quota. Behind several instances the effective limit is the limit times the instance count; a shared store is
 * the next step if a hard global quota is needed.
 */
export interface Decision { allowed: boolean; remaining: number; retryAfterSeconds: number; limit: number }

/** Both limiters answer the same question; the shared one is asynchronous because it asks the database. */
export interface Limiter { take(key: string): Decision | Promise<Decision> }

export class RateLimiter implements Limiter {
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

/**
 * A fixed one-minute window counted in the database, so the limit holds across every API process: the quota is the quota, not the quota times
 * the number of instances. It costs one small write per request, so it is opt-in (RATE_LIMIT_STORE=database). If the database cannot be reached
 * it falls back to this process's own in-memory limit rather than turning every request into an error.
 */
export class SharedRateLimiter implements Limiter {
  private fallback: RateLimiter; private calls = 0;
  constructor(private readonly db: { query: (sql: string, p?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> }, private readonly perMinute: number, now?: () => number) {
    if (!Number.isInteger(perMinute) || perMinute < 1) throw new Error('rate limit must be a positive whole number per minute');
    this.fallback = new RateLimiter(perMinute, now);
  }
  async take(key: string): Promise<Decision> {
    try {
      const r = await this.db.query(`INSERT INTO rate_window (key, window_start, hits) VALUES ($1, date_trunc('minute', now()), 1)
        ON CONFLICT (key, window_start) DO UPDATE SET hits = rate_window.hits + 1 RETURNING hits, 60 - extract(second from now())::int AS reset`, [key]);
      if (++this.calls % 500 === 0) void this.db.query("DELETE FROM rate_window WHERE window_start < now() - interval '10 minutes'").catch(() => undefined);
      const hits = Number(r.rows[0]!.hits); const allowed = hits <= this.perMinute;
      return { allowed, remaining: Math.max(0, this.perMinute - hits), retryAfterSeconds: allowed ? 0 : Math.max(1, Number(r.rows[0]!.reset)), limit: this.perMinute };
    } catch { return this.fallback.take(key); }
  }
}
