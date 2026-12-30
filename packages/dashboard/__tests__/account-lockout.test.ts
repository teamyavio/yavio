import { beforeEach, describe, expect, it, vi } from "vitest";

// ── mocks ──────────────────────────────────────────────────────────
const mockSelect = vi.fn();
const mockFrom = vi.fn();
const mockWhere = vi.fn();
const mockInsert = vi.fn();
const mockValues = vi.fn();
const mockDeleteWhere = vi.fn();

vi.mock("@/lib/db", () => ({
  getDb: vi.fn(() => ({
    select: mockSelect,
    insert: mockInsert,
    delete: vi.fn(() => ({ where: mockDeleteWhere })),
  })),
}));

vi.mock("drizzle-orm", () => ({
  eq: vi.fn((...args: unknown[]) => ({ type: "eq", args })),
  and: vi.fn((...args: unknown[]) => ({ type: "and", args })),
  gt: vi.fn((...args: unknown[]) => ({ type: "gt", args })),
}));

vi.mock("@yavio/db/schema", () => ({
  loginAttempts: { id: "id", email: "email", attemptedAt: "attemptedAt", ipAddress: "ipAddress" },
}));

import { beginPasswordAttempt, countAttempts } from "../lib/auth/account-lockout";

// ── helpers ────────────────────────────────────────────────────────
const HERE = "192.0.2.1";
const failures = (count: number, ipAddress: string | null = HERE) =>
  Array.from({ length: count }, () => ({ ipAddress }));
/** 40 failures from other networks. */
const ELSEWHERE = [1, 2, 3, 4].flatMap((n) => failures(10, `198.51.100.${n}`));

/** What the table holds before and after the new attempt is stored. */
function mockAttempts(...results: { ipAddress: string | null }[][]) {
  for (const rows of results) mockWhere.mockResolvedValueOnce(rows);
}

beforeEach(() => {
  vi.clearAllMocks();
  mockWhere.mockReset();
  mockSelect.mockReturnValue({ from: mockFrom });
  mockFrom.mockReturnValue({ where: mockWhere });
  mockInsert.mockReturnValue({ values: mockValues });
  mockValues.mockReturnValue({ returning: async () => [{ id: "attempt-1" }] });
});

// ── tests ──────────────────────────────────────────────────────────
describe("countAttempts", () => {
  it("counts an IPv6 /64 as one network, and unknown addresses as one", async () => {
    const rows = [
      ...failures(2, "2001:db8::1"),
      ...failures(1, "2001:db8::2"),
      ...failures(4, null),
    ];
    mockAttempts(rows, rows, rows);
    expect(await countAttempts("user@test.com", "2001:db8::3")).toEqual({
      fromNetwork: 3,
      total: 7,
    });
    expect(await countAttempts("user@test.com", "unknown")).toEqual({ fromNetwork: 4, total: 7 });
    expect(await countAttempts("user@test.com", HERE)).toEqual({ fromNetwork: 0, total: 7 });
  });
});

describe("beginPasswordAttempt", () => {
  const begin = (address = HERE) => beginPasswordAttempt("user@test.com", address);

  it("stores the attempt and hands back its release", async () => {
    mockAttempts(failures(9), failures(10));
    const attempt = await begin();

    expect(mockValues).toHaveBeenCalledWith({ email: "user@test.com", ipAddress: HERE });
    expect(mockDeleteWhere).not.toHaveBeenCalled();
    await attempt?.release();
    expect(mockDeleteWhere).toHaveBeenCalledOnce();
  });

  it("stores no address when the client's is unknown", async () => {
    mockAttempts([], failures(1, null));
    expect(await begin("unknown")).not.toBeNull();
    expect(mockValues).toHaveBeenCalledWith({ email: "user@test.com", ipAddress: null });
  });

  it("refuses after ten failures from the same network and counts nothing", async () => {
    mockAttempts(failures(10));
    expect(await begin()).toBeNull();
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("goes on for others while one network is refused", async () => {
    mockAttempts(ELSEWHERE, [...ELSEWHERE, ...failures(1)]);
    expect(await begin()).not.toBeNull();
  });

  it("refuses everyone after fifty failures", async () => {
    mockAttempts([...ELSEWHERE, ...failures(10, "198.51.100.5")]);
    expect(await begin()).toBeNull();
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it.each([
    ["from its network", failures(9), failures(11)],
    [
      "in total",
      [...ELSEWHERE, ...failures(9)],
      [...ELSEWHERE, ...failures(9), ...failures(2, null)],
    ],
  ])("takes back an attempt that is one too many %s", async (_, before, after) => {
    mockAttempts(before, after);
    expect(await begin()).toBeNull();
    expect(mockDeleteWhere).toHaveBeenCalledOnce();
  });
});
