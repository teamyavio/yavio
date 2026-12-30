import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { beginPasswordAttempt, checkLockout } from "@/lib/auth/account-lockout";
import { hashPassword } from "@/lib/auth/password";
import { decodeSession } from "@/lib/auth/session-token";
import { setPassword } from "@/lib/auth/set-password";
import { generateInviteToken } from "@/lib/invitation/token";
import {
  consumeAuthorizationCode,
  createAuthorizationCode,
  issueTokens,
  rotateRefreshToken,
  verifyAccessToken,
} from "@/lib/oauth/store";
import { type Database, createDb } from "@yavio/db/client";
import {
  invitations,
  loginAttempts,
  oauthClients,
  oauthCodes,
  users,
  workspaceMembers,
  workspaces,
} from "@yavio/db/schema";
import { and, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { encode } from "next-auth/jwt";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Password attempts, sessions and invitations against a real Postgres.

const pgUrl = process.env.DATABASE_URL;

const signedIn = vi.hoisted(() => ({
  as: null as { userId: string; email: string; name: string | null } | null,
}));
vi.mock("@/lib/auth/get-session", () => ({ getServerSession: async () => signedIn.as }));

import { PATCH as updateAccount } from "../app/api/auth/account/route";
import { POST as accept } from "../app/api/auth/invite/[token]/accept/route";
import { GET as lookUp } from "../app/api/auth/invite/[token]/route";
import { POST as register } from "../app/api/auth/register/route";

let ip = 0;
const request = (method: string, body?: unknown, from = `192.0.2.${++ip}`) =>
  new Request("http://localhost:3000/api/auth", {
    method,
    headers: { "Content-Type": "application/json", "x-forwarded-for": from },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const jwt = { secret: "test-secret", salt: "authjs.session-token" };

describe.skipIf(!pgUrl)("account security", () => {
  let db: Database;
  let user: { id: string; email: string };
  let workspaceId = "";
  let clientId = "";

  async function addUser() {
    const email = `account-${randomUUID()}@test.local`;
    const [row] = await db
      .insert(users)
      .values({ email, name: "Test", passwordHash: await hashPassword("old-password") })
      .returning({ id: users.id, email: users.email });
    return row;
  }

  beforeAll(async () => {
    db = createDb(pgUrl as string);
    await migrate(db, { migrationsFolder: join(process.cwd(), "..", "db", "drizzle") });
    vi.stubEnv("API_KEY_HASH_SECRET", "test");
  });
  afterAll(() => vi.unstubAllEnvs());

  beforeEach(async () => {
    signedIn.as = null;
    user = await addUser();
    const [workspace] = await db
      .insert(workspaces)
      .values({ name: "Test", slug: randomUUID(), ownerId: user.id })
      .returning({ id: workspaces.id });
    workspaceId = workspace.id;
    clientId = `client-${randomUUID()}`;
    await db.insert(oauthClients).values({
      clientId,
      registrationType: "dcr",
      redirectUris: ["https://client.test/callback"],
    });
  });

  describe("password attempts", () => {
    it("are counted with and without a client address", async () => {
      await beginPasswordAttempt(user.email, "192.0.2.1");
      await beginPasswordAttempt(user.email, "unknown");
      const rows = await db
        .select({ ip: loginAttempts.ipAddress })
        .from(loginAttempts)
        .where(eq(loginAttempts.email, user.email));
      expect(rows.map((r) => r.ip).sort()).toEqual(["192.0.2.1", null]);
    });

    it("lock the account after ten, and a released one does not count", async () => {
      for (let i = 0; i < 12; i++) {
        await (await beginPasswordAttempt(user.email, "192.0.2.1"))?.release();
      }
      expect((await checkLockout(user.email)).attempts).toBe(0);

      for (let i = 0; i < 10; i++) {
        expect(await beginPasswordAttempt(user.email, "192.0.2.1")).not.toBeNull();
      }
      expect(await beginPasswordAttempt(user.email, "192.0.2.1")).toBeNull();
      expect((await checkLockout(user.email)).locked).toBe(true);
    });

    it("made at the same time stay within the limit", async () => {
      const attempts = await Promise.all(
        Array.from({ length: 40 }, () => beginPasswordAttempt(user.email, "192.0.2.1")),
      );
      expect(attempts.filter(Boolean).length).toBeLessThanOrEqual(10);
    });
  });

  describe("a new password", () => {
    const cookie = (sessionVersion?: number) =>
      encode({ ...jwt, token: { sub: user.id, email: user.email, sessionVersion } });
    const session = async (token: string) => (await decodeSession({ ...jwt, token }))?.sub;
    const changePassword = () =>
      db.transaction(async (tx) => setPassword(tx, user.id, await hashPassword("new-password")));
    const newCode = () =>
      createAuthorizationCode({
        clientId,
        userId: user.id,
        workspaceId,
        redirectUri: "https://client.test/callback",
        scope: "analytics:read offline_access",
        codeChallenge: "challenge",
        resource: null,
      });
    const connect = (codeId: string) =>
      issueTokens({
        source: { codeId },
        clientId,
        userId: user.id,
        workspaceId,
        scope: "analytics:read offline_access",
        audience: "https://yavio.test/api/mcp",
        includeRefreshToken: true,
      });

    it("ends the sessions from before it, and only this account's", async () => {
      const before = [await cookie(), await cookie(0)];
      for (const token of before) expect(await session(token)).toBe(user.id);
      const other = await addUser();
      const others = await encode({ ...jwt, token: { sub: other.id } });

      await changePassword();
      for (const token of before) expect(await session(token)).toBeUndefined();
      expect(await session(await cookie(1))).toBe(user.id);
      expect(await session(others)).toBe(other.id);
    });

    it("disconnects MCP clients", async () => {
      const tokens = await connect((await consumeAuthorizationCode(await newCode())).id);
      expect(await verifyAccessToken(tokens.accessToken)).not.toBeNull();

      await changePassword();
      expect(await verifyAccessToken(tokens.accessToken)).toBeNull();
      await expect(
        rotateRefreshToken(tokens.refreshToken as string, clientId),
      ).rejects.toMatchObject({ error: "invalid_grant" });
    });

    it("voids authorization codes, also one being exchanged", async () => {
      const open = await newCode();
      const consumed = await consumeAuthorizationCode(await newCode());

      await changePassword();
      await expect(consumeAuthorizationCode(open)).rejects.toMatchObject({
        error: "invalid_grant",
      });
      await expect(connect(consumed.id)).rejects.toMatchObject({ error: "invalid_grant" });
      expect(await db.select().from(oauthCodes).where(eq(oauthCodes.userId, user.id))).toEqual([]);
    });

    it("leaves no valid token when a client connects at the same time", async () => {
      for (let i = 0; i < 5; i++) {
        const { id } = await consumeAuthorizationCode(await newCode());
        const [tokens] = await Promise.all([connect(id).catch(() => null), changePassword()]);
        if (tokens) expect(await verifyAccessToken(tokens.accessToken)).toBeNull();
      }
    });

    it("is set on the settings page after the current one is confirmed", async () => {
      signedIn.as = { userId: user.id, email: user.email, name: null };
      const change = (currentPassword: string) =>
        updateAccount(
          request("PATCH", {
            currentPassword,
            newPassword: "new-password",
            confirmNewPassword: "new-password",
          }),
        );
      const before = await cookie(0);

      expect((await change("not-the-password")).status).toBe(400);
      expect((await checkLockout(user.email)).attempts).toBe(1);
      expect(await session(before)).toBe(user.id);

      expect((await change("old-password")).status).toBe(200);
      expect((await checkLockout(user.email)).attempts).toBe(0);
      expect(await session(before)).toBeUndefined();
    });

    it("or a deleted account leaves no session", async () => {
      const gone = await encode({ ...jwt, token: { sub: randomUUID() } });
      expect(await session(gone)).toBeUndefined();
    });
  });

  describe("an invitation", () => {
    let token = "";
    let invitee: { id: string; email: string };
    const params = () => ({ params: Promise.resolve({ token }) });
    const membership = (userId: string) =>
      db
        .select({ role: workspaceMembers.role })
        .from(workspaceMembers)
        .where(
          and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)),
        );
    const signIn = (u: { id: string; email: string }) => {
      signedIn.as = { userId: u.id, email: u.email, name: null };
    };

    beforeEach(async () => {
      invitee = await addUser();
      const { raw, hash } = generateInviteToken();
      token = raw;
      await db.insert(invitations).values({
        workspaceId,
        email: invitee.email.toUpperCase(),
        role: "admin",
        invitedBy: user.id,
        token: hash,
        expiresAt: new Date(Date.now() + 60_000),
      });
    });

    it("is accepted once, by the invited address", async () => {
      signIn(invitee);
      const codes = (
        await Promise.all([accept(request("POST"), params()), accept(request("POST"), params())])
      ).map((r) => r.status);
      expect(codes.filter((c) => c === 200)).toHaveLength(1);
      expect(await membership(invitee.id)).toEqual([{ role: "admin" }]);
    });

    it("asks another account to sign in with the invited address", async () => {
      const other = await addUser();
      signIn(other);
      const res = await accept(request("POST"), params());
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe("YAVIO-3305");
      expect(await membership(other.id)).toEqual([]);

      signIn(invitee);
      expect((await accept(request("POST"), params())).status).toBe(200);
    });

    it("needs a session and a known token", async () => {
      expect((await accept(request("POST"), params())).status).toBe(401);
      signIn(invitee);
      token = "unknown";
      expect((await accept(request("POST"), params())).status).toBe(404);
      expect((await lookUp(request("GET"), params())).status).toBe(404);
    });

    it("shows its address in full to the invited account only", async () => {
      const shown = async () =>
        (await (await lookUp(request("GET"), params())).json()).invitation.email;
      expect(await shown()).toBe("A•••@TEST.LOCAL");
      signIn(invitee);
      expect(await shown()).toBe(invitee.email.toUpperCase());
    });
  });

  it("limits registrations per client address", async () => {
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) {
      codes.push((await register(request("POST", {}, "198.51.100.9"))).status);
    }
    expect(codes).toEqual([...Array(10).fill(400), 429]);
    expect((await register(request("POST", {}, "198.51.100.10"))).status).toBe(400);
  });
});
