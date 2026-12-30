import { beforeEach, describe, expect, it, vi } from "vitest";

// What config.ts makes of a login: NextAuth itself is not loaded here.

const mocks = vi.hoisted(() => ({
  attempt: vi.fn(),
  release: vi.fn(),
  verify: vi.fn(),
  rows: [] as unknown[],
}));
vi.mock("next-auth", () => ({ CredentialsSignin: class extends Error {} }));
vi.mock("next-auth/jwt", () => ({ decode: vi.fn() }));
vi.mock("next-auth/providers/credentials", () => ({ default: (options: unknown) => options }));
vi.mock("next-auth/providers/github", () => ({ default: vi.fn() }));
vi.mock("next-auth/providers/google", () => ({ default: vi.fn() }));
vi.mock("@/lib/auth/account-lockout", () => ({ beginPasswordAttempt: mocks.attempt }));
vi.mock("@/lib/auth/password", async (original) => ({
  ...(await original<typeof import("../lib/auth/password")>()),
  verifyPassword: mocks.verify,
}));
vi.mock("@/lib/db", () => ({
  getDb: () => ({
    select: () => ({ from: () => ({ where: () => ({ limit: async () => mocks.rows }) }) }),
  }),
}));

import { authConfig } from "../lib/auth/config";
import { NO_ACCOUNT_HASH, PasswordBusyError } from "../lib/auth/password";

type Authorize = (credentials: unknown, request: Request) => Promise<Record<string, unknown>>;
const { authorize } = authConfig.providers.at(-1) as unknown as { authorize: Authorize };

let ip = 0;
const login = (from = `192.0.2.${++ip}`, password = "password-1") =>
  authorize(
    { email: "user@test.local", password },
    new Request("http://localhost:3000", { headers: { "x-forwarded-for": from } }),
  );

describe("login", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.attempt.mockResolvedValue({ release: mocks.release });
    mocks.verify.mockResolvedValue(true);
    mocks.rows = [
      { id: "u-1", email: "user@test.local", name: "U", passwordHash: "hash", sessionVersion: 3 },
    ];
  });

  it("carries the account's session version into the token and the session", async () => {
    const user = await login();
    expect(user).toMatchObject({ id: "u-1", sessionVersion: 3 });
    expect(mocks.release).toHaveBeenCalledOnce();

    const callbacks = authConfig.callbacks as unknown as Record<
      "jwt" | "session",
      (args: unknown) => Promise<Record<string, unknown>>
    >;
    const token = await callbacks.jwt({ token: {}, user });
    expect(token).toMatchObject({ sub: "u-1", sessionVersion: 3 });
    expect(await callbacks.jwt({ token })).toEqual(token);
    expect(await callbacks.session({ session: { user: {} }, token })).toMatchObject({
      user: { id: "u-1" },
      sessionVersion: 3,
    });
    expect(
      await callbacks.session({ session: { user: {} }, token: { unverified: true } }),
    ).toMatchObject({ unverified: true });
  });

  it("keeps the attempt counted for a wrong password or an unknown account", async () => {
    mocks.verify.mockResolvedValue(false);
    expect(await login()).toBeNull();
    mocks.rows = [];
    expect(await login()).toBeNull();
    expect(mocks.attempt).toHaveBeenCalledTimes(2);
    expect(mocks.release).not.toHaveBeenCalled();
  });

  it("checks a password without an account too", async () => {
    mocks.verify.mockResolvedValue(true);
    for (const rows of [[], [{ id: "u-2", email: "user@test.local", passwordHash: null }]]) {
      mocks.rows = rows;
      expect(await login()).toBeNull();
      expect(mocks.verify).toHaveBeenLastCalledWith("password-1", NO_ACCOUNT_HASH);
    }
  });

  it("checks no password while the account is locked", async () => {
    mocks.attempt.mockResolvedValue(null);
    expect(await login()).toBeNull();
    expect(mocks.verify).not.toHaveBeenCalled();
  });

  it("says when it could not check: too many logins, or busy", async () => {
    mocks.verify.mockRejectedValueOnce(new PasswordBusyError());
    await expect(login()).rejects.toMatchObject({ code: "busy" });
    expect(mocks.release).toHaveBeenCalledOnce();

    for (let i = 0; i < 10; i++) await login("198.51.100.4");
    await expect(login("198.51.100.4")).rejects.toMatchObject({ code: "rate_limited" });
  });
});
