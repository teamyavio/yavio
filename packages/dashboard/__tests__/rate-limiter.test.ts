import { afterEach, describe, expect, it, vi } from "vitest";
import { RateLimiter } from "../lib/rate-limit/rate-limiter";

describe("RateLimiter", () => {
  let limiter: RateLimiter;

  afterEach(() => {
    limiter?.stop();
  });

  it("allows requests within limit", () => {
    limiter = new RateLimiter({ ratePerSecond: 10, burstCapacity: 10 });
    const result = limiter.consume("key1");
    expect(result.allowed).toBe(true);
  });

  it("rejects requests exceeding burst capacity", () => {
    limiter = new RateLimiter({ ratePerSecond: 1, burstCapacity: 3 });

    expect(limiter.consume("key1").allowed).toBe(true);
    expect(limiter.consume("key1").allowed).toBe(true);
    expect(limiter.consume("key1").allowed).toBe(true);

    const result = limiter.consume("key1");
    expect(result.allowed).toBe(false);
    if (!result.allowed) {
      expect(result.retryAfterMs).toBeGreaterThan(0);
    }
  });

  it("isolates different keys", () => {
    limiter = new RateLimiter({ ratePerSecond: 1, burstCapacity: 1 });

    expect(limiter.consume("key1").allowed).toBe(true);
    expect(limiter.consume("key1").allowed).toBe(false);
    expect(limiter.consume("key2").allowed).toBe(true);
  });

  it("tracks bucket count", () => {
    limiter = new RateLimiter({ ratePerSecond: 10, burstCapacity: 10 });

    limiter.consume("a");
    limiter.consume("b");
    expect(limiter.bucketCount).toBe(2);
  });

  it("forgets a key only once its bucket is full again", () => {
    vi.useFakeTimers();
    try {
      limiter = new RateLimiter({ ratePerSecond: 1 / 600, burstCapacity: 1 });
      limiter.start();
      limiter.consume("key1");
      expect(limiter.hasLeft("key1")).toBe(false);
      expect(limiter.hasLeft("key2")).toBe(true);

      vi.advanceTimersByTime(9 * 60_000);
      expect(limiter.knows("key1")).toBe(true);
      expect(limiter.consume("key1").allowed).toBe(false);

      vi.advanceTimersByTime(2 * 60_000);
      expect(limiter.knows("key1")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts and stops cleanup timer", () => {
    limiter = new RateLimiter({ ratePerSecond: 10, burstCapacity: 10 });
    limiter.start();
    limiter.stop();
  });
});
