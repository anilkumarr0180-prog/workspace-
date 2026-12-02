export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAtEpochSeconds: number;
  retryAfterSeconds: number;
}

/**
 * Shared rate-limit store interface.
 * Local development and tests use `InMemorySlidingWindowRateLimitStore`.
 * Multi-instance production deployments should provide a shared distributed store
 * (e.g., Redis / Upstash / atomic Postgres RPC) implementing this interface.
 */
export interface RateLimitStore {
  consume(key: string, limit: number, windowMs: number): Promise<RateLimitResult>;
}

export class InMemorySlidingWindowRateLimitStore implements RateLimitStore {
  private readonly buckets = new Map<string, number[]>();
  private lastPruneAt = 0;

  async consume(
    key: string,
    limit: number,
    windowMs: number
  ): Promise<RateLimitResult> {
    const now = Date.now();
    const windowStart = now - windowMs;

    if (now - this.lastPruneAt > windowMs) {
      this.prune(windowStart);
      this.lastPruneAt = now;
    }

    const existing = this.buckets.get(key) || [];
    const active = existing.filter((ts) => ts > windowStart);

    const oldest = active[0] ?? now;
    const resetAtMs = oldest + windowMs;
    const resetAtEpochSeconds = Math.ceil(resetAtMs / 1000);

    if (active.length >= limit) {
      this.buckets.set(key, active);
      const retryAfterSeconds = Math.max(1, Math.ceil((resetAtMs - now) / 1000));
      return {
        allowed: false,
        limit,
        remaining: 0,
        resetAtEpochSeconds,
        retryAfterSeconds,
      };
    }

    active.push(now);
    this.buckets.set(key, active);

    return {
      allowed: true,
      limit,
      remaining: Math.max(0, limit - active.length),
      resetAtEpochSeconds,
      retryAfterSeconds: 0,
    };
  }

  private prune(windowStart: number): void {
    for (const [key, timestamps] of this.buckets.entries()) {
      const active = timestamps.filter((ts) => ts > windowStart);
      if (active.length === 0) {
        this.buckets.delete(key);
      } else {
        this.buckets.set(key, active);
      }
    }
  }
}
