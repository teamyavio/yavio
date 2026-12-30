import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Which bearer tokens /api/mcp looks up at all (route.ts); the lookup and
// mcp-handler are replaced.

const lookUp = vi.hoisted(() => {
  vi.stubEnv("API_KEY_HASH_SECRET", "test");
  return vi.fn();
});
vi.mock("mcp-handler", () => ({
  createMcpHandler: () => vi.fn(),
  withMcpAuth: () => async () => new Response(null, { status: 200 }),
}));
vi.mock("@/lib/mcp/auth", async (original) => ({
  ...(await original<typeof import("@/lib/mcp/auth")>()),
  preflightMcpAuth: lookUp,
}));
vi.mock("@/lib/db", () => ({ getDb: vi.fn() }));

import { POST } from "@/app/api/[transport]/route";
import { rateLimitConfigs } from "@/lib/rate-limit/config";

const send = async (token: string | undefined, address: string) => {
  const headers = new Headers({ "x-forwarded-for": address });
  if (token) headers.set("authorization", `Bearer ${token}`);
  const res = await POST(new Request("http://localhost/api/mcp", { method: "POST", headers }), {
    params: Promise.resolve({ transport: "mcp" }),
  });
  return res.status;
};

const perToken = rateLimitConfigs.analytics.burstCapacity;
const perAddress = rateLimitConfigs.mcpRejected.burstCapacity;

describe("rate limits of /api/mcp", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    lookUp.mockReset();
    lookUp.mockImplementation(async (request: Request) =>
      Boolean(request.headers.get("authorization")?.includes("good")),
    );
  });
  afterEach(() => vi.useRealTimers());
  afterAll(() => vi.unstubAllEnvs());

  it("gives every accepted token its own budget, whatever its address", async () => {
    for (let i = 0; i < perToken; i++) expect(await send("good-1", "192.0.2.1")).toBe(200);
    expect(await send("good-1", "192.0.2.1")).toBe(429);
    expect(await send("good-2", "192.0.2.1")).toBe(200);
  });

  it("looks up only so many different tokens an address gets wrong", async () => {
    expect(await send("good-3", "2001:db8::1")).toBe(200);
    for (let i = 0; i < perAddress; i++) await send(`bad-${i}`, `2001:db8::${i + 2}`);
    lookUp.mockClear();
    expect(await send("bad-new", "2001:db8::1")).toBe(429);
    expect(lookUp).not.toHaveBeenCalled();

    // A token in use goes on, and so do other addresses.
    expect(await send("good-3", "2001:db8::1")).toBe(200);
    expect(await send("good-4", "2001:db8:0:1::1")).toBe(200);

    vi.advanceTimersByTime(1000);
    expect(await send("good-5", "2001:db8::1")).toBe(200);
  });

  it("counts a token that is sent again and again once towards its address", async () => {
    for (let i = 0; i < perToken; i++) expect(await send("bad-loop", "192.0.2.3")).toBe(200);
    expect(await send("bad-loop", "192.0.2.3")).toBe(429);
    for (let i = 0; i < perAddress - 1; i++) {
      expect(await send(`bad-loop-${i}`, "192.0.2.3")).toBe(200);
    }
    expect(await send("bad-loop-last", "192.0.2.3")).toBe(429);
  });

  it("limits requests without a token by address", async () => {
    for (let i = 0; i < perToken; i++) expect(await send(undefined, "192.0.2.4")).toBe(200);
    expect(await send(undefined, "192.0.2.4")).toBe(429);
  });
});
