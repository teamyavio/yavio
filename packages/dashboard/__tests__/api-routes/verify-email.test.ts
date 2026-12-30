import { beforeEach, describe, expect, it, vi } from "vitest";

// Links, passwords and limits are tested in email-confirmation.integration.test.ts.
const mocks = vi.hoisted(() => ({
  confirmEmail: vi.fn(),
  findSignUp: vi.fn(),
  beginPasswordAttempt: vi.fn(),
  verifyPassword: vi.fn(),
}));
vi.mock("@/lib/auth/email-confirmation", () => ({
  confirmEmail: mocks.confirmEmail,
  findSignUp: mocks.findSignUp,
}));
vi.mock("@/lib/auth/account-lockout", () => ({
  beginPasswordAttempt: mocks.beginPasswordAttempt,
}));
vi.mock("@/lib/auth/password", async (original) => ({
  ...(await original<typeof import("../../lib/auth/password")>()),
  verifyPassword: mocks.verifyPassword,
}));

import { POST } from "../../app/api/auth/verify-email/route";

const post = (body: unknown) =>
  POST(
    new Request("http://localhost:3000/api/auth/verify-email", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  );
const BODY = { token: "abc", password: "password-1" };

describe("POST /api/auth/verify-email", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.findSignUp.mockResolvedValue({ email: "jane@example.com", passwordHash: "hash" });
    mocks.beginPasswordAttempt.mockResolvedValue({ release: vi.fn() });
    mocks.verifyPassword.mockResolvedValue(true);
    mocks.confirmEmail.mockResolvedValue(true);
  });

  it("returns 400 without a token or password", async () => {
    for (const body of [null, { token: "abc" }, { password: "password-1" }]) {
      const res = await post(body);
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe("YAVIO-3050");
    }
  });

  it("returns 400 for an invalid link without checking the password", async () => {
    mocks.findSignUp.mockResolvedValue(null);
    const res = await post(BODY);
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("YAVIO-3007");
    expect(mocks.verifyPassword).not.toHaveBeenCalled();
  });

  it("returns 400 for a wrong password and keeps the link", async () => {
    mocks.verifyPassword.mockResolvedValue(false);
    const res = await post(BODY);
    expect((await res.json()).code).toBe("YAVIO-3701");
    expect(mocks.confirmEmail).not.toHaveBeenCalled();
  });

  it("returns 400 when the link was used up meanwhile", async () => {
    mocks.confirmEmail.mockResolvedValue(false);
    expect((await post(BODY)).status).toBe(400);
  });

  it("confirms and returns the address to sign in with", async () => {
    const res = await post(BODY);
    expect(res.status).toBe(200);
    expect((await res.json()).email).toBe("jane@example.com");
    expect(mocks.confirmEmail).toHaveBeenCalledWith("abc");
  });
});
