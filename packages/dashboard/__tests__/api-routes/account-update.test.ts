import { type Mock, beforeEach, describe, expect, it, vi } from "vitest";

// ── mocks ──────────────────────────────────────────────────────────
const mockSelect = vi.fn();
const mockSelectFrom = vi.fn();
const mockSelectWhere = vi.fn();
const mockUpdate = vi.fn();
const mockUpdateSet = vi.fn();
const mockUpdateWhere = vi.fn();
const mockUpdateReturning = vi.fn();

vi.mock("@/lib/auth/get-session", () => ({
  getServerSession: vi.fn(),
}));

vi.mock("@/lib/auth/password", async (original) => ({
  ...(await original<typeof import("../../lib/auth/password")>()),
  verifyPassword: vi.fn(),
  hashPassword: vi.fn(async () => "new-hash-123"),
}));

// Counting attempts and storing a password are tested against Postgres in
// account-security.integration.test.ts.
const mockRelease = vi.fn();
const mockBeginAttempt = vi.fn();
vi.mock("@/lib/auth/account-lockout", () => ({
  beginPasswordAttempt: (...args: unknown[]) => mockBeginAttempt(...args),
}));
const mockSetPassword = vi.fn();
vi.mock("@/lib/auth/set-password", () => ({
  setPassword: (...args: unknown[]) => mockSetPassword(...args),
}));

vi.mock("@/lib/db", () => ({
  getDb: vi.fn(() => ({
    select: mockSelect,
    update: mockUpdate,
    transaction: async (work: (tx: unknown) => Promise<unknown>) => work("tx"),
  })),
}));

// The route also deletes accounts, through lib/erasure, whose worker loads
// the real db client; mocked here like account-delete.test.ts does, so the
// drizzle-orm mock below stays the only database this file knows.
vi.mock("@/lib/erasure/requests", () => ({
  deleteAccountWithErasure: vi.fn(),
}));
vi.mock("@/lib/erasure", () => ({
  kickErasure: vi.fn(),
}));

vi.mock("drizzle-orm", () => ({
  eq: vi.fn(),
}));

vi.mock("@yavio/db/schema", () => ({
  users: {
    id: "id",
    name: "name",
    email: "email",
    passwordHash: "passwordHash",
    updatedAt: "updatedAt",
  },
  workspaces: { id: "id", ownerId: "ownerId" },
}));

vi.mock("@yavio/shared/error-codes", () => ({
  ErrorCode: {
    DASHBOARD: {
      SESSION_EXPIRED: "YAVIO-3000",
      ACCOUNT_LOCKED_BRUTE_FORCE: "YAVIO-3003",
      VALIDATION_FAILED: "YAVIO-3050",
      INVALID_PASSWORD: "YAVIO-3701",
    },
  },
}));

import { PATCH } from "../../app/api/auth/account/route";
import { getServerSession } from "../../lib/auth/get-session";
import { verifyPassword } from "../../lib/auth/password";

const mockGetSession = getServerSession as Mock;
const mockVerifyPassword = verifyPassword as Mock;

// ── helpers ────────────────────────────────────────────────────────
function makeRequest(body: unknown) {
  return new Request("http://localhost:3000/api/auth/account", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

// ── tests ──────────────────────────────────────────────────────────
describe("PATCH /api/auth/account", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockBeginAttempt.mockResolvedValue({ release: mockRelease });
    mockSetPassword.mockResolvedValue(true);
    mockUpdate.mockReturnValue({ set: mockUpdateSet });
    mockUpdateSet.mockReturnValue({ where: mockUpdateWhere });
    mockUpdateWhere.mockReturnValue({ returning: mockUpdateReturning });
    mockUpdateReturning.mockResolvedValue([{ id: "u-1", name: "Updated", email: "t@t.com" }]);
  });

  it("returns 401 when not authenticated", async () => {
    mockGetSession.mockResolvedValue(null);
    const res = await PATCH(makeRequest({ name: "Test" }));
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.code).toBe("YAVIO-3000");
  });

  it("updates name successfully", async () => {
    mockGetSession.mockResolvedValue({ userId: "u-1", email: "t@t.com", name: null });

    const res = await PATCH(makeRequest({ name: "New Name" }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.user).toBeDefined();
    expect(mockUpdate).toHaveBeenCalled();
  });

  it("returns 400 for invalid name (empty)", async () => {
    mockGetSession.mockResolvedValue({ userId: "u-1", email: "t@t.com", name: null });

    const res = await PATCH(makeRequest({ name: "" }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe("YAVIO-3050");
  });

  it("changes password successfully", async () => {
    mockGetSession.mockResolvedValue({ userId: "u-1", email: "t@t.com", name: null });
    mockVerifyPassword.mockResolvedValue(true);

    mockSelect.mockReturnValue({ from: mockSelectFrom });
    mockSelectFrom.mockReturnValue({ where: mockSelectWhere });
    mockSelectWhere.mockReturnValue({
      limit: vi.fn().mockResolvedValue([{ passwordHash: "old-hash" }]),
    });

    const res = await PATCH(
      makeRequest({
        currentPassword: "oldpass123",
        newPassword: "newpass123",
        confirmNewPassword: "newpass123",
      }),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.message).toBe("Password updated");
    expect(mockSetPassword).toHaveBeenCalledWith("tx", "u-1", "new-hash-123", "old-hash");
    expect(mockRelease).toHaveBeenCalledOnce();
  });

  it("returns 429 while the account is locked", async () => {
    mockGetSession.mockResolvedValue({ userId: "u-1", email: "t@t.com", name: null });
    mockBeginAttempt.mockResolvedValue(null);
    mockSelect.mockReturnValue({ from: mockSelectFrom });
    mockSelectFrom.mockReturnValue({ where: mockSelectWhere });
    mockSelectWhere.mockReturnValue({
      limit: vi.fn().mockResolvedValue([{ passwordHash: "old-hash", email: "t@t.com" }]),
    });

    const res = await PATCH(
      makeRequest({
        currentPassword: "oldpass123",
        newPassword: "newpass123",
        confirmNewPassword: "newpass123",
      }),
    );
    expect(res.status).toBe(429);
    expect((await res.json()).code).toBe("YAVIO-3003");
    expect(mockVerifyPassword).not.toHaveBeenCalled();
    expect(mockSetPassword).not.toHaveBeenCalled();
  });

  it("returns 400 when current password is incorrect", async () => {
    mockGetSession.mockResolvedValue({ userId: "u-1", email: "t@t.com", name: null });
    mockVerifyPassword.mockResolvedValue(false);

    mockSelect.mockReturnValue({ from: mockSelectFrom });
    mockSelectFrom.mockReturnValue({ where: mockSelectWhere });
    mockSelectWhere.mockReturnValue({
      limit: vi.fn().mockResolvedValue([{ passwordHash: "old-hash" }]),
    });

    const res = await PATCH(
      makeRequest({
        currentPassword: "wrongpass",
        newPassword: "newpass123",
        confirmNewPassword: "newpass123",
      }),
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe("YAVIO-3701");
  });

  it("returns 400 when passwords do not match", async () => {
    mockGetSession.mockResolvedValue({ userId: "u-1", email: "t@t.com", name: null });

    const res = await PATCH(
      makeRequest({
        currentPassword: "oldpass123",
        newPassword: "newpass123",
        confirmNewPassword: "different456",
      }),
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe("YAVIO-3050");
  });

  it("returns 400 for OAuth user trying to change password", async () => {
    mockGetSession.mockResolvedValue({ userId: "u-1", email: "t@t.com", name: null });

    mockSelect.mockReturnValue({ from: mockSelectFrom });
    mockSelectFrom.mockReturnValue({ where: mockSelectWhere });
    mockSelectWhere.mockReturnValue({
      limit: vi.fn().mockResolvedValue([{ passwordHash: null }]),
    });

    const res = await PATCH(
      makeRequest({
        currentPassword: "anything",
        newPassword: "newpass123",
        confirmNewPassword: "newpass123",
      }),
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe("YAVIO-3701");
  });
});
