import { randomUUID } from "node:crypto";
import { type Database, createDb } from "@yavio/db/client";
import { apiKeys, projects, users, workspaceMembers, workspaces } from "@yavio/db/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Who may change projects and API keys (.specs/dashboard/architecture.md
// §7.2.2), through the routes against a real Postgres.

const pgUrl = process.env.DATABASE_URL;

const signedIn = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/lib/auth/get-session", () => ({
  getServerSession: async () => ({
    userId: signedIn.userId,
    email: "user@test.local",
    name: null,
    sessionVersion: 0,
  }),
}));
vi.mock("@/lib/erasure", () => ({ kickErasure: vi.fn() }));

import * as rotateRoute from "../app/api/workspaces/[workspaceId]/projects/[projectId]/keys/[keyId]/rotate/route";
import * as keyRoute from "../app/api/workspaces/[workspaceId]/projects/[projectId]/keys/[keyId]/route";
import * as keysRoute from "../app/api/workspaces/[workspaceId]/projects/[projectId]/keys/route";
import * as projectRoute from "../app/api/workspaces/[workspaceId]/projects/[projectId]/route";
import * as projectsRoute from "../app/api/workspaces/[workspaceId]/projects/route";

describe.skipIf(!pgUrl)("project and API key roles", () => {
  let db: Database;
  let params: { workspaceId: string; projectId: string; keyId: string };

  const request = (method: string, body?: unknown) =>
    new Request("http://localhost:3000/api", {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const context = () => ({ params: Promise.resolve(params) });

  /** Every write, in an order in which each one can succeed. */
  const writes: Record<string, () => Promise<Response | undefined>> = {
    "create a project": () =>
      projectsRoute.POST(request("POST", { name: "Second project" }), context()),
    "update a project": () => projectRoute.PATCH(request("PATCH", { name: "Renamed" }), context()),
    "create a key": () => keysRoute.POST(request("POST", { name: "New" }), context()),
    "rotate a key": () => rotateRoute.POST(request("POST", {}), context()),
    "delete a project": () => projectRoute.DELETE(request("DELETE"), context()),
  };
  const revokeKey = () => keyRoute.DELETE(request("DELETE"), context());
  const reads: Record<string, () => Promise<Response | undefined>> = {
    "list projects": () => projectsRoute.GET(request("GET"), context()),
    "see a project": () => projectRoute.GET(request("GET"), context()),
    "list keys": () => keysRoute.GET(request("GET"), context()),
  };

  async function signInAs(role: string) {
    const [user] = await db
      .insert(users)
      .values({ email: `${role}-${randomUUID()}@test.local` })
      .returning({ id: users.id });
    await db
      .insert(workspaceMembers)
      .values({ workspaceId: params.workspaceId, userId: user.id, role });
    signedIn.userId = user.id;
  }

  beforeAll(() => {
    db = createDb(pgUrl as string);
    vi.stubEnv("API_KEY_HASH_SECRET", "test");
  });
  afterAll(() => vi.unstubAllEnvs());

  beforeEach(async () => {
    const [owner] = await db
      .insert(users)
      .values({ email: `owner-${randomUUID()}@test.local` })
      .returning({ id: users.id });
    const [workspace] = await db
      .insert(workspaces)
      .values({ name: "Test", slug: randomUUID(), ownerId: owner.id })
      .returning({ id: workspaces.id });
    const [project] = await db
      .insert(projects)
      .values({ workspaceId: workspace.id, name: "First project", slug: "first" })
      .returning({ id: projects.id });
    const [key] = await db
      .insert(apiKeys)
      .values({
        workspaceId: workspace.id,
        projectId: project.id,
        keyHash: randomUUID(),
        keyPrefix: "yav_test",
      })
      .returning({ id: apiKeys.id });
    params = { workspaceId: workspace.id, projectId: project.id, keyId: key.id };
  });

  it.each(["viewer", "member"])("a %s sees projects and keys and changes nothing", async (role) => {
    await signInAs(role);
    for (const [name, read] of Object.entries(reads)) {
      expect((await read())?.status, name).toBe(200);
    }
    for (const [name, write] of [...Object.entries(writes), ["revoke a key", revokeKey] as const]) {
      const res = await write();
      expect(res?.status, name).toBe(403);
      expect((await res?.json())?.code, name).toBe("YAVIO-3100");
    }

    const [project] = await db.select().from(projects).where(eq(projects.id, params.projectId));
    expect(project.name).toBe("First project");
    const keys = await db.select().from(apiKeys).where(eq(apiKeys.projectId, params.projectId));
    expect(keys.map((k) => k.revokedAt)).toEqual([null]);
  });

  it.each(["admin", "owner"])("an %s manages projects and keys", async (role) => {
    await signInAs(role);
    for (const [name, write] of Object.entries(writes)) {
      expect((await write())?.ok, name).toBe(true);
    }
    expect(await db.select().from(projects).where(eq(projects.id, params.projectId))).toEqual([]);
  });

  it("an admin revokes a key", async () => {
    await signInAs("admin");
    expect((await revokeKey())?.status).toBe(200);
    expect((await revokeKey())?.status).toBe(409);
  });

  it("an admin revokes a rotated key before its grace period ends", async () => {
    await signInAs("admin");
    const rotated = await rotateRoute.POST(request("POST", { gracePeriodMinutes: 60 }), context());
    expect(rotated?.status).toBe(201);
    const revokedAt = async () => {
      const [key] = await db.select().from(apiKeys).where(eq(apiKeys.id, params.keyId));
      return key.revokedAt?.getTime() ?? 0;
    };
    expect(await revokedAt()).toBeGreaterThan(Date.now());

    expect((await revokeKey())?.status).toBe(200);
    expect(await revokedAt()).toBeLessThanOrEqual(Date.now());
    expect((await revokeKey())?.status).toBe(409);
  });
});
