/**
 * Zero-leak In-Memory Sliding-Window Rate Limiter per IP.
 *
 * Guarantees bounded RAM even under distributed IP spoofing:
 *   - Automatically prunes expired timestamps on access and on a background `.unref()` sweep
 *   - Enforces a hard cap (`maxTrackedKeys = 8192`) with FIFO/LRU Map eviction
 */

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly retryAfterSec: number;
}

export class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, number[]>();
  private readonly sweepTimer: ReturnType<typeof setInterval>;

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs = 60_000,
    private readonly maxTrackedKeys = 8192,
  ) {
    this.sweepTimer = setInterval(() => {
      this.pruneAll(Date.now());
    }, Math.min(30_000, Math.max(2000, this.windowMs)));
    this.sweepTimer.unref();
  }

  consume(rawKey: string, now = Date.now()): RateLimitDecision {
    const key = rawKey || 'unknown';
    const cutoff = now - this.windowMs;

    let hits = this.buckets.get(key);
    if (hits) {
      while (hits.length > 0 && (hits[0] ?? 0) <= cutoff) {
        hits.shift();
      }
      // Refresh LRU insertion order
      this.buckets.delete(key);
      this.buckets.set(key, hits);
    } else {
      if (this.buckets.size >= this.maxTrackedKeys) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey !== undefined) this.buckets.delete(oldestKey);
      }
      hits = [];
      this.buckets.set(key, hits);
    }

    if (hits.length >= this.maxRequests) {
      const oldest = hits[0] ?? now;
      const retryAfterMs = Math.max(1000, oldest + this.windowMs - now);
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec: Math.ceil(retryAfterMs / 1000),
      };
    }

    hits.push(now);
    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - hits.length),
      retryAfterSec: 0,
    };
  }

  private pruneAll(now: number): void {
    const cutoff = now - this.windowMs;
    for (const [k, hits] of this.buckets.entries()) {
      while (hits.length > 0 && (hits[0] ?? 0) <= cutoff) {
        hits.shift();
      }
      if (hits.length === 0) this.buckets.delete(k);
    }
  }

  dispose(): void {
    clearInterval(this.sweepTimer);
    this.buckets.clear();
  }
}
