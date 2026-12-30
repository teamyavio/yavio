import { randomUUID } from "node:crypto";
import type { ClickHouseClient } from "@clickhouse/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  DASHBOARD_TEST_PASSWORD,
  adminClient,
  applyMigrations,
  clickhouseUrl,
} from "./helpers/clickhouse";

// The settings every analytics query runs with, on a real ClickHouse.

const url = clickhouseUrl();
const workspaceId = `ws-${randomUUID()}`;
const projectId = `p-${randomUUID()}`;

describe.skipIf(!url)("analytics queries on a real ClickHouse", () => {
  let admin: ClickHouseClient;
  let queryAnalytics: typeof import("@/lib/clickhouse/analytics-client").queryAnalytics;
  const run = (query: string, settings?: Record<string, string | number>) =>
    queryAnalytics<Record<string, unknown>>({ workspaceId, projectId, query, settings });

  beforeAll(async () => {
    admin = adminClient(url as URL);
    await applyMigrations(admin);
    await admin.command({
      query: `ALTER USER yavio_dashboard IDENTIFIED BY '${DASHBOARD_TEST_PASSWORD}'`,
    });
    vi.stubEnv("CLICKHOUSE_URL", (url as URL).toString());
    vi.stubEnv("CLICKHOUSE_DASHBOARD_PASSWORD", DASHBOARD_TEST_PASSWORD);
    vi.spyOn(console, "error").mockImplementation(() => {});
    ({ queryAnalytics } = await import("@/lib/clickhouse/analytics-client"));
    await admin.insert({
      table: "events",
      values: [workspaceId, `ws-${randomUUID()}`].map((workspace_id) => ({
        event_id: randomUUID(),
        workspace_id,
        project_id: projectId,
        trace_id: "t",
        session_id: "s",
        event_type: "tool_call",
        event_name: "search",
        source: "server",
        timestamp: new Date().toISOString().slice(0, 23).replace("T", " "),
      })),
      format: "JSONEachRow",
    });
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await admin?.close();
  });

  it("read the project they are for", async () => {
    expect(await run("SELECT workspace_id FROM events")).toEqual([{ workspace_id: workspaceId }]);
  });

  it.each(["SQL_workspace_id = 'other'", "max_memory_usage = 0", "readonly = 0"])(
    "keep their settings: SETTINGS %s is rejected",
    async (setting) => {
      await expect(run(`SELECT count() FROM events SETTINGS ${setting}`)).rejects.toMatchObject({
        code: "YAVIO-3407",
        status: 400,
      });
    },
  );

  it("cannot be made writable by a caller's settings", async () => {
    await expect(
      run("SELECT count() FROM events SETTINGS max_threads = 1", { readonly: 0 }),
    ).rejects.toMatchObject({ code: "YAVIO-3407" });
  });

  it("stop at their memory limit", async () => {
    await expect(
      run("SELECT uniqExact(number) AS n FROM numbers(5000000)", { max_memory_usage: 20_000_000 }),
    ).rejects.toMatchObject({ code: "YAVIO-3408", status: 422 });
  });
});
