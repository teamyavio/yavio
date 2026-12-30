interface TokenBucket {
  tokens: number;
  lastRefill: number;
}

export interface RateLimitConfig {
  ratePerSecond: number;
  burstCapacity: number;
}

export class RateLimiter {
  private readonly buckets = new Map<string, TokenBucket>();
  private readonly config: RateLimitConfig;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;

  constructor(config: RateLimitConfig) {
    this.config = config;
  }

  start(): void {
    if (this.cleanupTimer) return;
    this.cleanupTimer = setInterval(() => this.cleanup(), 60_000);
  }

  stop(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }

  consume(key: string, tokens = 1): { allowed: true } | { allowed: false; retryAfterMs: number } {
    const now = Date.now();
    let bucket = this.buckets.get(key);

    if (!bucket) {
      bucket = { tokens: this.config.burstCapacity, lastRefill: now };
      this.buckets.set(key, bucket);
    }

    bucket.tokens = this.tokensNow(bucket, now);
    bucket.lastRefill = now;

    if (bucket.tokens >= tokens) {
      bucket.tokens -= tokens;
      return { allowed: true };
    }

    const deficit = tokens - bucket.tokens;
    const retryAfterMs = Math.ceil((deficit / this.config.ratePerSecond) * 1000);
    return { allowed: false, retryAfterMs };
  }

  /** Whether `key` has a token left; takes none. */
  hasLeft(key: string): boolean {
    const bucket = this.buckets.get(key);
    return !bucket || this.tokensNow(bucket, Date.now()) >= 1;
  }

  /** Whether `key` was used recently, so that its bucket is not full again. */
  knows(key: string): boolean {
    return this.buckets.has(key);
  }

  private tokensNow(bucket: TokenBucket, now: number): number {
    const elapsed = (now - bucket.lastRefill) / 1000;
    return Math.min(this.config.burstCapacity, bucket.tokens + elapsed * this.config.ratePerSecond);
  }

  /** Forgets the buckets that are full again: a new one starts full. */
  private cleanup(): void {
    const now = Date.now();
    for (const [key, bucket] of this.buckets) {
      if (this.tokensNow(bucket, now) >= this.config.burstCapacity) {
        this.buckets.delete(key);
      }
    }
  }

  get bucketCount(): number {
    return this.buckets.size;
  }
}
