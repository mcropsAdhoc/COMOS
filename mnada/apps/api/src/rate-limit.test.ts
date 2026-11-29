import { describe, expect, it } from 'vitest';
import { RateLimiter } from './rate-limit.js';

describe('RateLimiter', () => {
  it('allows the limit per minute, then refuses with a retry time, then recovers', () => {
    let t = 0; const l = new RateLimiter(60, () => t);
    for (let i = 0; i < 60; i++) expect(l.take('a').allowed).toBe(true);
    const refused = l.take('a');
    expect(refused).toMatchObject({ allowed: false, retryAfterSeconds: 1 });
    t += 1000; expect(l.take('a').allowed).toBe(true);        // one token per second at 60/min
    expect(l.take('a').allowed).toBe(false);
  });
  it('keys are independent', () => {
    const l = new RateLimiter(1, () => 0);
    expect(l.take('x').allowed).toBe(true); expect(l.take('x').allowed).toBe(false); expect(l.take('y').allowed).toBe(true);
  });
  it('never refills past the limit, however long it idles', () => {
    let t = 0; const l = new RateLimiter(5, () => t);
    l.take('k'); t += 3_600_000;
    expect(l.take('k').remaining).toBe(4);
  });
  it('memory stays bounded under a flood of distinct keys', () => {
    let t = 0; const l = new RateLimiter(10, () => t, 1000);
    for (let i = 0; i < 20_000; i++) { t += 1; l.take(`ip:${i}`); }
    expect(l.size).toBeLessThanOrEqual(1000);
  });
  it('rejects nonsense limits', () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) expect(() => new RateLimiter(bad)).toThrow();
  });
});
