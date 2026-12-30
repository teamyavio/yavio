import type { RateLimitConfig } from "./rate-limiter";

export const rateLimitConfigs = {
  authLogin: { ratePerSecond: 10 / 60, burstCapacity: 10 } satisfies RateLimitConfig,
  authOther: { ratePerSecond: 30 / 60, burstCapacity: 30 } satisfies RateLimitConfig,
  analytics: { ratePerSecond: 60 / 60, burstCapacity: 60 } satisfies RateLimitConfig,
  // Different bearer tokens /api/mcp did not accept, per client address. Hosted
  // clients share a few addresses, and each sends an expired one now and then.
  mcpRejected: { ratePerSecond: 5, burstCapacity: 300 } satisfies RateLimitConfig,
  // Mails telling an address that a sign-up found its account, per address.
  existingAccountMail: { ratePerSecond: 3 / 3600, burstCapacity: 3 } satisfies RateLimitConfig,
  management: { ratePerSecond: 30 / 60, burstCapacity: 30 } satisfies RateLimitConfig,
  health: { ratePerSecond: 60 / 60, burstCapacity: 60 } satisfies RateLimitConfig,
};

export type RateLimitGroup = keyof typeof rateLimitConfigs;
