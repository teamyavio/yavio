import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { hashPassword, verifyPassword } from "@/lib/auth/password";
import { MAX_RESETS_PER_HOUR } from "@/lib/auth/password-reset";
import { type Database, createDb } from "@yavio/db/client";
import { loginAttempts, users, verificationTokens } from "@yavio/db/schema";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The whole reset, both routes against a real Postgres; only the mail
// transport is replaced.

const pgUrl = process.env.DATABASE_URL;

const sendEmail = vi.hoisted(() => vi.fn(async (..._args: string[]) => true));
const background = vi.hoisted(() => [] as Promise<unknown>[]);
vi.mock("@/lib/email/send", () => ({ sendEmail }));
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: (fn: () => Promise<unknown>) => background.push(fn()),
}));

import { POST as forgot } from "../app/api/auth/forgot-password/route";
import { POST as reset } from "../app/api/auth/reset-password/route";

let ip = 0;
const post = (body: unknown, from = `192.0.2.${++ip}`) =>
  new Request("http://localhost:3000/api/auth", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-forwarded-for": from },
    body: JSON.stringify(body),
  });

async function ask(email: string) {
  const res = await forgot(post({ email }));
  await Promise.all(background.splice(0));
  return res;
}
const lastToken = () =>
  /https:\/\/yavio\.test\/reset-password\?token=([0-9a-f]{64})/.exec(
    sendEmail.mock.calls.at(-1)?.[2] ?? "",
  )?.[1] ?? "";
const choose = (token: string, password: string) =>
  reset(post({ token, password, confirmPassword: password }));

describe.skipIf(!pgUrl)("password reset", () => {
  let db: Database;
  let email = "";
  let userId = "";

  beforeAll(async () => {
    db = createDb(pgUrl as string);
    await migrate(db, { migrationsFolder: join(process.cwd(), "..", "db", "drizzle") });
    vi.stubEnv("SMTP_HOST", "smtp.test");
    vi.stubEnv("APP_URL", "https://yavio.test");
    vi.stubEnv("NEXTAUTH_SECRET", "test");
    vi.stubEnv("API_KEY_HASH_SECRET", "test");
  });
  afterAll(() => vi.unstubAllEnvs());

  beforeEach(async () => {
    sendEmail.mockClear();
    email = `reset-${randomUUID()}@test.local`;
    const [user] = await db
      .insert(users)
      .values({ email, name: "Reset <b>", passwordHash: await hashPassword("old-password") })
      .returning();
    userId = user.id;
  });

  const passwordIs = async (password: string) => {
    const [user] = await db.select().from(users).where(eq(users.id, userId));
    return verifyPassword(password, user.passwordHash as string);
  };

  it("mails a link that sets a new password once and lifts the login lockout", async () => {
    await db.insert(loginAttempts).values({ email, ipAddress: "192.0.2.1" });

    expect((await ask(email)).status).toBe(200);
    expect(sendEmail).toHaveBeenCalledOnce();
    expect(sendEmail.mock.calls[0][0]).toBe(email);
    expect(sendEmail.mock.calls[0][2]).toContain("Reset &lt;b&gt;");
    const token = lastToken();
    const [row] = await db
      .select()
      .from(verificationTokens)
      .where(eq(verificationTokens.userId, userId));
    expect(row.tokenHash).not.toBe(token);

    expect((await choose(token, "new-password")).status).toBe(200);
    expect(await passwordIs("new-password")).toBe(true);
    expect(await passwordIs("old-password")).toBe(false);
    expect(await db.select().from(loginAttempts).where(eq(loginAttempts.email, email))).toEqual([]);

    expect((await choose(token, "third-password")).status).toBe(400);
    expect(await passwordIs("new-password")).toBe(true);
  });

  it("answers the same for an unknown address and sends nothing", async () => {
    const known = await ask(email);
    sendEmail.mockClear();
    const unknown = await ask(`nobody-${randomUUID()}@test.local`);
    expect(unknown.status).toBe(known.status);
    expect(await unknown.json()).toEqual(await known.json());
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("voids the other open links once one was used", async () => {
    await ask(email);
    const first = lastToken();
    await ask(email);
    expect((await choose(lastToken(), "new-password")).status).toBe(200);
    expect((await choose(first, "other-password")).status).toBe(400);
  });

  it("lets only one of two concurrent requests use a link", async () => {
    await ask(email);
    const token = lastToken();
    const codes = (
      await Promise.all([choose(token, "password-one"), choose(token, "password-two")])
    ).map((r) => r.status);
    expect(codes.sort()).toEqual([200, 400]);
  });

  it("refuses an expired link", async () => {
    await ask(email);
    await db
      .update(verificationTokens)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(verificationTokens.userId, userId));
    expect((await choose(lastToken(), "new-password")).status).toBe(400);
    expect(await passwordIs("old-password")).toBe(true);
  });

  it("caps the mails one account gets, whatever addresses ask", async () => {
    for (let i = 0; i < MAX_RESETS_PER_HOUR + 2; i++) {
      expect((await ask(email)).status).toBe(200);
    }
    expect(sendEmail).toHaveBeenCalledTimes(MAX_RESETS_PER_HOUR);
  });

  it("limits requests per client address", async () => {
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) {
      codes.push((await forgot(post({ email: "x@test.local" }, "198.51.100.7"))).status);
    }
    await Promise.all(background.splice(0));
    expect(codes.slice(0, 10)).toEqual(Array(10).fill(200));
    expect(codes[10]).toBe(429);
  });

  it("says so when email is not configured in production", async () => {
    vi.stubEnv("SMTP_HOST", "");
    vi.stubEnv("NODE_ENV", "production");
    try {
      const res = await ask(email);
      expect(res.status).toBe(503);
      expect((await res.json()).code).toBe("YAVIO-3012");
    } finally {
      vi.stubEnv("SMTP_HOST", "smtp.test");
      vi.stubEnv("NODE_ENV", "test");
    }
  });

  it("rejects a malformed body", async () => {
    expect((await forgot(post({ email: "nope" }))).status).toBe(400);
    expect((await forgot(post(null))).status).toBe(400);
  });
});
