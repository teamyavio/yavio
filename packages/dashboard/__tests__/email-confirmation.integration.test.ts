import { randomUUID } from "node:crypto";
import { MAX_ATTEMPTS } from "@/lib/auth/account-lockout";
import { MAX_CONFIRMATION_MAILS, deleteExpiredSignUps } from "@/lib/auth/email-confirmation";
import { hashResetToken } from "@/lib/auth/password-reset";
import { decodeSession } from "@/lib/auth/session-token";
import { HousekeepingJob } from "@/lib/housekeeping/job";
import { emailedInviteToken, generateInviteToken } from "@/lib/invitation/token";
import { type Database, createDb } from "@yavio/db/client";
import {
  apiKeys,
  invitations,
  loginAttempts,
  oauthAccounts,
  projects,
  users,
  verificationTokens,
  workspaceMembers,
  workspaces,
} from "@yavio/db/schema";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Confirming a sign-up's email address, through the routes against a real
// Postgres; only the mail transport and NextAuth's shell are replaced.

const pgUrl = process.env.DATABASE_URL;

const sendEmail = vi.hoisted(() => vi.fn(async (..._args: string[]) => true));
const decode = vi.hoisted(() => vi.fn());
const signedIn = vi.hoisted(() => ({ as: null as Record<string, unknown> | null }));
vi.mock("@/lib/email/send", () => ({ sendEmail }));
vi.mock("@/lib/auth/get-session", () => ({ getServerSession: async () => signedIn.as }));
vi.mock("next-auth", () => ({ CredentialsSignin: class extends Error {} }));
vi.mock("next-auth/jwt", () => ({ decode }));
vi.mock("next-auth/providers/credentials", () => ({ default: (options: unknown) => options }));
vi.mock("next-auth/providers/github", () => ({ default: vi.fn() }));
vi.mock("next-auth/providers/google", () => ({ default: vi.fn() }));

import { POST as acceptInvite } from "../app/api/auth/invite/[token]/accept/route";
import { POST as registerRoute } from "../app/api/auth/register/route";
import { POST as resetRoute } from "../app/api/auth/reset-password/route";
import { POST as verifyRoute } from "../app/api/auth/verify-email/route";
import { POST as inviteRoute } from "../app/api/workspaces/[workspaceId]/members/invite/route";
import { authConfig } from "../lib/auth/config";

const HOUR = 60 * 60 * 1000;
const PASSWORD = "password-1";

let ip = 0;
const request = (body?: unknown) => {
  ip++;
  return new Request("http://localhost:3000/api/auth", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-forwarded-for": `10.1.${ip >> 8}.${ip & 255}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
};

type Authorize = (credentials: unknown, request: Request) => Promise<{ id: string } | null>;
const { authorize } = authConfig.providers.at(-1) as unknown as { authorize: Authorize };
const login = (email: string, password = PASSWORD) => authorize({ email, password }, request());

const register = async (email: string, inviteToken?: string) => {
  const res = await registerRoute(
    request({ name: "Jane", email, password: PASSWORD, confirmPassword: PASSWORD, inviteToken }),
  );
  return { status: res.status, body: await res.json() };
};
const verify = async (token: string, password = PASSWORD) => {
  const res = await verifyRoute(request({ token, password }));
  return { status: res.status, code: (await res.json()).code };
};
const mailsTo = (email: string) => sendEmail.mock.calls.filter(([to]) => to === email);
const tokenIn = (mail: string[]) =>
  /https:\/\/yavio\.test\/verify-email\?token=([0-9a-f]{64})/.exec(mail[2])?.[1] ?? "";

describe.skipIf(!pgUrl)("email confirmation", () => {
  let db: Database;
  let email = "";

  const account = async () => (await db.select().from(users).where(eq(users.email, email)))[0];
  /** Lets the sign-up's 24 hours run out. */
  async function expire() {
    const past = new Date(Date.now() - 1000);
    const { id } = await account();
    await db.update(users).set({ confirmBy: past }).where(eq(users.id, id));
    await db
      .update(verificationTokens)
      .set({ expiresAt: past })
      .where(eq(verificationTokens.userId, id));
  }

  beforeAll(() => {
    db = createDb(pgUrl as string);
    vi.stubEnv("APP_URL", "https://yavio.test");
    vi.stubEnv("NEXTAUTH_SECRET", "test");
    vi.stubEnv("API_KEY_HASH_SECRET", "test");
  });
  afterAll(() => vi.unstubAllEnvs());

  beforeEach(() => {
    vi.stubEnv("SMTP_HOST", "smtp.test");
    sendEmail.mockClear();
    sendEmail.mockResolvedValue(true);
    signedIn.as = null;
    email = `confirm-${randomUUID()}@test.local`;
  });

  it("activates a sign-up through the emailed link and its password, once", async () => {
    expect(await register(email)).toMatchObject({
      status: 201,
      body: { confirmEmail: true, emailSent: true },
    });
    const [mail] = mailsTo(email);
    expect(mail[2]).not.toContain("Jane");
    const token = tokenIn(mail);

    await expect(login(email)).rejects.toMatchObject({ code: "unconfirmed" });
    expect(await verify("unknown")).toEqual({ status: 400, code: "YAVIO-3007" });
    expect(await verify(token, "wrong-password")).toEqual({ status: 400, code: "YAVIO-3701" });
    await expect(login(email)).rejects.toMatchObject({ code: "unconfirmed" });

    expect((await verify(token)).status).toBe(200);
    expect(await verify(token)).toEqual({ status: 400, code: "YAVIO-3007" });
    expect(await login(email)).toMatchObject({ id: (await account()).id });
    expect(await account()).toMatchObject({ confirmBy: null, emailVerified: true });
  });

  it("counts wrong passwords on the confirmation page like failed logins", async () => {
    await register(email);
    const token = tokenIn(mailsTo(email)[0]);
    // From other addresses, as each request here has its own.
    await db.insert(loginAttempts).values(Array(MAX_ATTEMPTS - 1).fill({ email }));
    expect((await verify(token, "wrong-password")).status).toBe(400);
    expect(await verify(token)).toEqual({ status: 429, code: "YAVIO-3003" });
  });

  it("sends a new link at sign-in, up to a limit, and only with the right password", async () => {
    await register(email);
    expect(await login(email, "wrong-password")).toBeNull();
    expect(mailsTo(email)).toHaveLength(1);

    for (let i = 0; i < MAX_CONFIRMATION_MAILS + 1; i++) {
      await expect(login(email)).rejects.toMatchObject({ code: "unconfirmed" });
    }
    expect(mailsTo(email)).toHaveLength(MAX_CONFIRMATION_MAILS);
    expect((await register(email.replace("confirm", "Confirm"))).body.emailSent).toBe(false);
    expect(sendEmail).toHaveBeenCalledTimes(MAX_CONFIRMATION_MAILS);
    expect((await verify(tokenIn(mailsTo(email)[1]))).status).toBe(200);
  });

  it("does not count mails that could not be sent, and says so", async () => {
    sendEmail.mockResolvedValue(false);
    expect((await register(email)).body).toMatchObject({ confirmEmail: true, emailSent: false });
    for (let i = 0; i < MAX_CONFIRMATION_MAILS; i++) {
      await expect(login(email)).rejects.toMatchObject({ code: "unconfirmed_unsent" });
    }
    sendEmail.mockResolvedValue(true);
    await expect(login(email)).rejects.toMatchObject({ code: "unconfirmed" });
    expect((await verify(tokenIn(mailsTo(email).at(-1) ?? []))).status).toBe(200);
  });

  it("gives an address free again when it was not confirmed in time", async () => {
    await register(email);
    const first = (await account()).id;
    await register(email);
    expect((await account()).id).toBe(first);

    await expire();
    await expect(login(email)).rejects.toMatchObject({ code: "unconfirmed_expired" });
    expect((await verify(tokenIn(mailsTo(email)[0]))).status).toBe(400);
    expect((await register(email)).status).toBe(201);
    expect((await account()).id).not.toBe(first);
    expect((await verify(tokenIn(mailsTo(email)[2]))).status).toBe(200);
  });

  it("counts a password reset by email as confirmation", async () => {
    await register(email);
    const token = randomUUID();
    await db.insert(verificationTokens).values({
      userId: (await account()).id,
      tokenHash: hashResetToken(token),
      type: "password_reset",
      expiresAt: new Date(Date.now() + HOUR),
    });
    const password = "new-password";
    const reset = await resetRoute(request({ token, password, confirmPassword: password }));
    expect(reset.status).toBe(200);
    expect(await login(email, password)).not.toBeNull();
  });

  it("asks for nothing without SMTP", async () => {
    vi.stubEnv("SMTP_HOST", "");
    expect((await register(email)).body).toMatchObject({ confirmEmail: false });
    expect(sendEmail).not.toHaveBeenCalled();
    expect(await login(email)).not.toBeNull();
  });

  it("keeps an account that was activated while SMTP was off", async () => {
    await register(email);
    vi.stubEnv("SMTP_HOST", "");
    expect(await login(email)).not.toBeNull();
    vi.stubEnv("SMTP_HOST", "smtp.test");

    const later = new Date(Date.now() + 1000 * HOUR);
    await deleteExpiredSignUps(db, { now: later, email });
    expect(await login(email)).not.toBeNull();
  });

  it("answers a sign-up for an address with an account like any other, and mails the owner", async () => {
    const created = await register(email);
    await verify(tokenIn(mailsTo(email)[0]));
    const before = await account();
    sendEmail.mockClear();

    for (let i = 0; i < 5; i++) expect(await register(email)).toEqual(created);
    expect(await account()).toEqual(before);
    // An address gets three of these mails an hour at most.
    expect(mailsTo(email)).toHaveLength(3);
    const [, subject, html] = mailsTo(email)[0];
    expect(subject).toBe("You already have a Yavio account");
    expect(html).toContain("https://yavio.test/forgot-password");
    expect(html).not.toContain("Jane");
  });

  it("says that the mail could not be sent, with and without an account", async () => {
    sendEmail.mockResolvedValue(false);
    const created = await register(email);
    expect(created.body).toMatchObject({ confirmEmail: true, emailSent: false });
    expect(await register(email)).toEqual(created);
  });

  it("names an address that has an account without SMTP", async () => {
    vi.stubEnv("SMTP_HOST", "");
    await register(email);
    expect((await register(email)).status).toBe(409);
  });

  describe("with an invitation", () => {
    let workspaceId = "";

    beforeEach(async () => {
      const [owner] = await db
        .insert(users)
        .values({ email: `owner-${randomUUID()}@test.local`, emailVerified: true })
        .returning();
      const [ws] = await db
        .insert(workspaces)
        .values({ name: "Team", slug: randomUUID(), ownerId: owner.id })
        .returning();
      await db
        .insert(workspaceMembers)
        .values({ workspaceId: ws.id, userId: owner.id, role: "owner" });
      workspaceId = ws.id;
      signedIn.as = { userId: owner.id, email: owner.email, name: null, sessionVersion: 0 };
    });

    const invite = async (to: string) => {
      const res = await inviteRoute(request({ email: to, role: "member" }), {
        params: Promise.resolve({ workspaceId }),
      });
      return (await res?.json()) as { emailSent: boolean; inviteUrl?: string };
    };

    it("needs no second email when it was emailed, and joins", async () => {
      expect(await invite(email)).toMatchObject({ emailSent: true });
      const token = /\/invite\/([0-9a-f]+)/.exec(mailsTo(email)[0][2])?.[1] ?? "";
      expect((await register(email, token)).body).toMatchObject({ confirmEmail: false });
      expect(mailsTo(email)).toHaveLength(1);
      expect(await login(email)).not.toBeNull();
      // Whoever holds the emailed link reads the address's mail.
      expect((await register(email, token)).status).toBe(409);

      const { id } = await account();
      signedIn.as = { userId: id, email, name: null, sessionVersion: 0 };
      const accepted = await acceptInvite(request(), { params: Promise.resolve({ token }) });
      expect(accepted.status).toBe(200);
      expect(
        await db
          .select({ role: workspaceMembers.role })
          .from(workspaceMembers)
          .where(
            and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, id)),
          ),
      ).toEqual([{ role: "member" }]);
    });

    it("is confirmed like any sign-up when an admin passed the link on", async () => {
      sendEmail.mockResolvedValue(false);
      const token = /\/invite\/([0-9a-f]+)$/.exec((await invite(email)).inviteUrl ?? "")?.[1] ?? "";
      expect(token).toHaveLength(64);
      expect((await register(email, token)).body).toMatchObject({ confirmEmail: true });
    });

    it("confirms no other address, and nothing once it has expired", async () => {
      const { raw, hash } = generateInviteToken();
      await db.insert(invitations).values({
        workspaceId,
        email: `someone-${randomUUID()}@test.local`,
        role: "member",
        invitedBy: (signedIn.as as { userId: string }).userId,
        token: hash,
        expiresAt: new Date(Date.now() + HOUR),
      });
      const token = emailedInviteToken(raw);
      expect((await register(email, token)).body).toMatchObject({ confirmEmail: true });

      email = `late-${randomUUID()}@test.local`;
      await db
        .update(invitations)
        .set({ email, expiresAt: new Date(Date.now() - HOUR) })
        .where(eq(invitations.token, hash));
      expect((await register(email, token)).body).toMatchObject({ confirmEmail: true });
    });
  });

  it("housekeeping deletes only sign-ups that can no longer be confirmed", async () => {
    const signUp = async (state: "open" | "expired") => {
      email = `hk-${randomUUID()}@test.local`;
      await register(email);
      if (state === "expired") await expire();
      return account();
    };
    const workspaceOf = async (ownerId: string) =>
      (await db.select().from(workspaces).where(eq(workspaces.ownerId, ownerId)))[0];

    const gone = await signUp("expired");
    const pending = await signUp("open");
    const confirmed = await signUp("open");
    await verify(tokenIn(mailsTo(email)[0]));
    // As accounts from before the column existed, whatever email_verified says.
    const [old] = await db
      .insert(users)
      .values({
        email: `old-${randomUUID()}@test.local`,
        passwordHash: "hash",
        emailVerified: false,
        createdAt: new Date(Date.now() - 1000 * HOUR),
      })
      .returning();

    // Null while another test file's run holds the lock.
    await vi.waitFor(async () => {
      const report = await new HousekeepingJob({ db }).runOnce();
      expect(report?.expired_sign_ups).toBeGreaterThanOrEqual(1);
    });

    const exists = async (id: string) =>
      (await db.select({ id: users.id }).from(users).where(eq(users.id, id))).length === 1;
    expect(await exists(gone.id)).toBe(false);
    expect(await workspaceOf(gone.id)).toBeUndefined();
    for (const kept of [pending, confirmed, old]) {
      expect(await exists(kept.id), kept.email).toBe(true);
    }
  });

  describe("an expired sign-up that was used all the same", () => {
    // Which only a release without confirm_by can bring about.
    type Ids = { userId: string; workspaceId: string; projectId: string; otherWorkspace: string };
    const traces: Record<string, (ids: Ids) => Promise<unknown>> = {
      "a confirmed address": ({ userId }) =>
        db.update(users).set({ emailVerified: true }).where(eq(users.id, userId)),
      "a changed password": ({ userId }) =>
        db.update(users).set({ sessionVersion: 1 }).where(eq(users.id, userId)),
      "an API key": ({ workspaceId, projectId }) =>
        db
          .insert(apiKeys)
          .values({ workspaceId, projectId, keyHash: randomUUID(), keyPrefix: "yav_" }),
      "a second project": ({ workspaceId }) =>
        db.insert(projects).values({ workspaceId, name: "Second", slug: "second" }),
      "a second workspace": ({ userId }) =>
        db.insert(workspaces).values({ name: "Second", slug: randomUUID(), ownerId: userId }),
      "a colleague": async ({ workspaceId }) => {
        const [other] = await db
          .insert(users)
          .values({ email: `other-${randomUUID()}@test.local` })
          .returning();
        await db.insert(workspaceMembers).values({ workspaceId, userId: other.id, role: "member" });
      },
      "a membership elsewhere": ({ userId, otherWorkspace }) =>
        db.insert(workspaceMembers).values({ workspaceId: otherWorkspace, userId, role: "member" }),
      "an invitation sent elsewhere": ({ userId, otherWorkspace }) =>
        db.insert(invitations).values({
          workspaceId: otherWorkspace,
          email: "someone@test.local",
          role: "member",
          invitedBy: userId,
          token: randomUUID(),
          expiresAt: new Date(Date.now() + HOUR),
        }),
      "a linked provider": ({ userId }) =>
        db
          .insert(oauthAccounts)
          .values({ userId, provider: "github", providerAccountId: randomUUID() }),
    };

    it.each(Object.keys(traces))("stays with %s", async (trace) => {
      await register(email);
      await expire();
      const { id: userId } = await account();
      const [{ id: workspaceId }] = await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.ownerId, userId));
      const [{ id: projectId }] = await db
        .select()
        .from(projects)
        .where(eq(projects.workspaceId, workspaceId));
      const [owner] = await db
        .insert(users)
        .values({ email: `owner-${randomUUID()}@test.local` })
        .returning();
      const [{ id: otherWorkspace }] = await db
        .insert(workspaces)
        .values({ name: "Other", slug: randomUUID(), ownerId: owner.id })
        .returning();

      await traces[trace]({ userId, workspaceId, projectId, otherWorkspace });
      expect(await deleteExpiredSignUps(db, { email })).toBe(0);
      await register(email);
      expect((await account()).id).toBe(userId);
    });

    it("stops waiting as soon as its session is seen", async () => {
      await register(email);
      const { id } = await account();
      decode.mockResolvedValue({ sub: id });
      expect(await decodeSession({ secret: "test", salt: "test", token: "any" })).toEqual({
        sub: id,
      });
      expect((await account()).confirmBy).toBeNull();
    });
  });

  it("does not delete a sign-up that is being confirmed", async () => {
    await register(email);
    const { id } = await account();
    const now = new Date(Date.now() + 25 * HOUR);
    let deleting: Promise<number> | undefined;
    await db.transaction(async (tx) => {
      await tx.update(users).set({ confirmBy: null }).where(eq(users.id, id));
      deleting = deleteExpiredSignUps(createDb(pgUrl as string), { now, email });
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    expect(await deleting).toBe(0);
    expect((await account()).id).toBe(id);
  });
});
