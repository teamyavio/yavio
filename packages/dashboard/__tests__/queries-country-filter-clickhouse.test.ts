import { randomUUID } from "node:crypto";
import type { ClickHouseClient } from "@clickhouse/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  DASHBOARD_TEST_PASSWORD,
  adminClient,
  applyMigrations,
  clickhouseUrl,
} from "./helpers/clickhouse";

// #47: the country filter on a real ClickHouse, as yavio_dashboard.
// country_code is LowCardinality(Nullable(String)): a call without a country
// must be found as "unknown" and must not match any country.

const url = clickhouseUrl();

let feed: typeof import("@/lib/queries/invocations");
let detail: typeof import("@/lib/queries/tool-detail");
let filter: typeof import("@/lib/queries/country-filter");
let admin: ClickHouseClient;

const ws = `ws-${randomUUID().slice(0, 8)}`;
const project = `p-${randomUUID().slice(0, 8)}`;

function at(offsetDays: number): string {
  const iso = new Date(Date.now() + offsetDays * 86_400_000).toISOString();
  return iso.replace("T", " ").replace("Z", "");
}

const ctx = { workspaceId: ws, projectId: project, from: at(-3), to: at(1) };

const call = (country: string | null, extra: Record<string, unknown> = {}) => ({
  event_id: randomUUID(),
  workspace_id: ws,
  project_id: project,
  trace_id: `t-${randomUUID().slice(0, 8)}`,
  session_id: "s1",
  event_type: "tool_call",
  event_name: "search",
  source: "server",
  status: "success",
  platform: "chatgpt",
  country_code: country,
  timestamp: at(-1),
  ...extra,
});

describe.skipIf(!url)("country filter on a real ClickHouse (#47)", () => {
  const savedEnv = {
    CLICKHOUSE_URL: process.env.CLICKHOUSE_URL,
    CLICKHOUSE_DASHBOARD_PASSWORD: process.env.CLICKHOUSE_DASHBOARD_PASSWORD,
  };

  beforeAll(async () => {
    admin = adminClient(url as URL);
    await applyMigrations(admin);
    await admin.command({
      query: `ALTER USER yavio_dashboard IDENTIFIED BY '${DASHBOARD_TEST_PASSWORD}'`,
    });
    process.env.CLICKHOUSE_URL = (url as URL).toString();
    process.env.CLICKHOUSE_DASHBOARD_PASSWORD = DASHBOARD_TEST_PASSWORD;
    vi.resetModules();
    feed = await import("@/lib/queries/invocations");
    detail = await import("@/lib/queries/tool-detail");
    filter = await import("@/lib/queries/country-filter");

    await admin.insert({
      table: "events",
      values: [
        call("DE"),
        call("DE"),
        call("AT"),
        call("US", { event_name: "book", platform: "claude" }),
        call(null),
        call(null),
        call(null, { event_name: "book" }),
        // Outside the range, and not a tool call: never an option.
        call("FR", { timestamp: at(-10) }),
        call("IT", { event_type: "track" }),
      ],
      format: "JSONEachRow",
    });
  });

  afterAll(async () => {
    await admin?.close();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
  });

  it("offers the countries of the range by calls, unknown last", async () => {
    expect(await filter.queryInvocationCountries(ctx)).toEqual(["DE", "AT", "US", "unknown"]);
    expect(await filter.queryInvocationCountries(ctx, "book")).toEqual(["US", "unknown"]);
    expect(await filter.queryInvocationCountries({ ...ctx, platform: ["claude"] })).toEqual(["US"]);
  });

  it.each([
    [undefined, 7],
    [["DE"], 2],
    [["DE", "AT"], 3],
    [["unknown"], 3],
    [["US", "unknown"], 4],
    [["FR"], 0],
  ])("narrows the invocation feed to %j", async (country, expected) => {
    const { invocations, total } = await feed.queryInvocationFeed(ctx, 1, 25, { country });
    expect(total).toBe(expected);
    expect(invocations).toHaveLength(expected);
    if (country) {
      expect(invocations.every((r) => country.includes(r.countryCode ?? "unknown"))).toBe(true);
    }
  });

  it("narrows a tool's invocations and their total", async () => {
    const list = async (countries?: string[]) => {
      const r = await detail.queryToolRecentInvocations(ctx, "search", 1, 25, countries);
      return [r.invocations.length, Number(r.total)];
    };
    expect(await list()).toEqual([5, 5]);
    expect(await list(["DE"])).toEqual([2, 2]);
    expect(await list(["AT", "unknown"])).toEqual([3, 3]);
    expect(await list(["US"])).toEqual([0, 0]);
  });

  it("pages a tool's calls of the same millisecond once each, also one stored twice", async () => {
    const timestamp = at(-2);
    const rows = Array.from({ length: 20 }, () => call("DE", { event_name: "ties", timestamp }));
    await admin.insert({ table: "events", values: rows, format: "JSONEachRow" });
    await admin.insert({ table: "events", values: rows.slice(0, 5), format: "JSONEachRow" });

    const seen: string[] = [];
    for (let page = 1; page <= 7; page++) {
      const r = await detail.queryToolRecentInvocations(ctx, "ties", page, 3);
      expect(r.total).toBe(20);
      seen.push(...r.invocations.map((i) => i.eventId));
    }
    expect(seen).toHaveLength(20);
    expect(new Set(seen)).toEqual(new Set(rows.map((r) => r.event_id)));
  });
});
