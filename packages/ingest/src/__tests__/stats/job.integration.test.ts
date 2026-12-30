import { randomUUID } from "node:crypto";
import { type ClickHouseClient, type ClickHouseSettings, createClient } from "@clickhouse/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { StatsJob } from "../../stats/job.js";
import type { StatsJobSession, StatsJobStore } from "../../stats/store.js";
import {
  disconnect,
  getClient,
  runMigrations,
  testClickHouseUrl,
} from "../integration/helpers/clickhouse-setup.js";

// #85 step 3 against a real ClickHouse, as the job's own user yavio_rollup —
// so this also proves migration 0015 grants it enough, and nothing reads
// data through the superuser.

const NOW = new Date("2026-10-14T03:00:00Z");
const ROLLUP_PASSWORD = "rollup-test";
const silent = { info: () => {}, warn: () => {}, error: () => {} };

/** In-memory run state; the Postgres store has its own test. */
class MemoryStore implements StatsJobStore {
  lastSuccess = new Map<string, Date>();
  failures = new Map<string, string>();
  locked = false;
  retention = new Map<string, number>();
  constructor(public projects: string[]) {}
  async withLock<T>(fn: (s: StatsJobSession) => Promise<T>): Promise<T | null> {
    if (this.locked) return null;
    return fn({
      listProjects: async () =>
        this.projects.map((id) => ({ id, retentionMonths: this.retention.get(id) ?? 13 })),
      getLastSuccess: async (job) => this.lastSuccess.get(job) ?? null,
      recordSuccess: async (job, at) => {
        this.lastSuccess.set(job, at);
      },
      recordFailure: async (job, _at, error) => {
        this.failures.set(job, error);
      },
    });
  }
}

let rollup: ClickHouseClient;

function event(project: string, timestamp: string, o: Record<string, unknown> = {}) {
  return {
    event_id: randomUUID(),
    workspace_id: `ws-${project}`,
    project_id: project,
    trace_id: "t",
    session_id: "s-default",
    event_type: "tool_call",
    event_name: "search",
    timestamp,
    source: "server",
    ...o,
  };
}

async function insert(rows: object[], settings: ClickHouseSettings = {}) {
  await getClient().insert({
    table: "events",
    values: rows,
    format: "JSONEachRow",
    clickhouse_settings: settings,
  });
}

async function rows(query: string, params: Record<string, unknown>) {
  const r = await getClient().query({ query, query_params: params, format: "JSONEachRow" });
  return r.json<Record<string, unknown>>();
}

function job(store: StatsJobStore) {
  return new StatsJob({ clickhouse: rollup, store, logger: silent });
}

// A run is one statement per table and month; a backfill of four months is
// 16 of them, each ~0.1–0.3 s on an almost empty ClickHouse — near vitest's
// default 5 s once the session map (#145) joined the prelude.
describe("statistics job (#85)", { timeout: 30_000 }, () => {
  beforeAll(async () => {
    await runMigrations();
    await getClient().command({
      query: `ALTER USER yavio_rollup IDENTIFIED BY '${ROLLUP_PASSWORD}'`,
    });
    const url = new URL(testClickHouseUrl());
    url.username = "yavio_rollup";
    url.password = ROLLUP_PASSWORD;
    rollup = createClient({ url: url.toString() });
  });

  afterAll(async () => {
    await rollup?.close();
    await disconnect();
  });

  let project: string;
  beforeEach(() => {
    project = `p-${randomUUID().slice(0, 8)}`;
  });

  it("backfills every month that still has events on the first run, as yavio_rollup", async () => {
    await insert([
      event(project, "2026-08-05 10:00:00.000"),
      event(project, "2026-09-05 10:00:00.000"),
      event(project, "2026-10-05 10:00:00.000"),
    ]);
    const store = new MemoryStore([project]);
    const report = await job(store).runIfDue(NOW);

    expect(report?.tables.every((t) => t.status === "done")).toBe(true);
    expect(report?.tables[0].months).toEqual(["2026-08-01", "2026-09-01", "2026-10-01"]);
    const totals = await rows(
      "SELECT toString(day) AS day, events FROM stats_daily WHERE project_id = {p:String} AND slice = 'total' ORDER BY day",
      { p: project },
    );
    expect(totals.map((r) => [r.day, Number(r.events)])).toEqual([
      ["2026-08-05", 1],
      ["2026-09-05", 1],
      ["2026-10-05", 1],
    ]);
  });

  it("is idempotent: running a month twice gives identical partitions", async () => {
    await insert([
      event(project, "2026-10-02 10:00:00.000", { user_id: "u1" }),
      event(project, "2026-10-03 10:00:00.000", {
        user_id: "u2",
        event_type: "conversion",
        event_name: "buy",
        conversion_value: 5,
        conversion_currency: "EUR",
      }),
    ]);
    const snapshot = async () =>
      JSON.stringify(
        await rows("SELECT * FROM stats_daily WHERE project_id = {p:String} ORDER BY ALL", {
          p: project,
        }),
      );
    const store = new MemoryStore([project]);
    await job(store).runIfDue(NOW);
    const first = await snapshot();
    store.lastSuccess.clear(); // force a second run the same day
    await job(store).runIfDue(NOW);
    expect(await snapshot()).toBe(first);
  });

  it("counts a batch that was stored twice once", async () => {
    const batch = [
      event(project, "2026-10-02 10:00:00.000"),
      event(project, "2026-10-02 11:00:00.000"),
    ];
    // events is a ReplacingMergeTree: a background merge between the inserts
    // and the count below would collapse the copies and fail the precondition
    // (seen in a full-suite run). Merges stay off until the count.
    await getClient().command({ query: "SYSTEM STOP MERGES events" });
    let raw: Record<string, unknown>[];
    try {
      await insert(batch);
      // Stored a second time, past insert deduplication (as before #90).
      await insert(batch, { insert_deduplicate: 0 });
      raw = await rows("SELECT count() AS n FROM events WHERE project_id = {p:String}", {
        p: project,
      });
    } finally {
      await getClient().command({ query: "SYSTEM START MERGES events" });
    }
    expect(Number(raw[0].n)).toBe(4);

    await job(new MemoryStore([project])).runIfDue(NOW);
    const total = await rows(
      "SELECT sum(events) AS n FROM stats_daily WHERE project_id = {p:String} AND slice = 'total'",
      { p: project },
    );
    expect(Number(total[0].n)).toBe(2);
  });

  it("counts the same event stored with two timestamps once (a clamped SDK resend)", async () => {
    const id = randomUUID();
    await insert([
      event(project, "2026-10-02 10:00:00.000", { event_id: id }),
      event(project, "2026-10-02 10:07:00.000", { event_id: id }),
    ]);
    await job(new MemoryStore([project])).runIfDue(NOW);
    const total = await rows(
      "SELECT sum(events) AS n FROM stats_daily WHERE project_id = {p:String} AND slice = 'total'",
      { p: project },
    );
    expect(Number(total[0].n)).toBe(1);
  });

  it("catches up every month since the last success, and does not run twice a day", async () => {
    await insert([
      event(project, "2026-08-20 10:00:00.000"),
      event(project, "2026-10-01 10:00:00.000"),
    ]);
    const store = new MemoryStore([project]);
    for (const t of ["stats_daily", "stats_users_daily", "stats_users_periods", "stats_cohorts"]) {
      store.lastSuccess.set(t, new Date("2026-08-10T03:00:00Z"));
    }
    const first = await job(store).runIfDue(NOW);
    expect(first?.tables[0]).toMatchObject({
      status: "done",
      months: ["2026-08-01", "2026-09-01", "2026-10-01"],
    });

    // A restart later the same day: the state says it already ran.
    const again = await job(store).runIfDue(new Date("2026-10-14T21:00:00Z"));
    expect(again?.tables.every((t) => t.status === "skipped")).toBe(true);
  });

  it("counts a month once when a restart left the previous run's INSERT running (#203)", async () => {
    await insert([
      event(project, "2026-09-02 10:00:00.000"),
      event(project, "2026-09-03 10:00:00.000"),
    ]);
    const store = new MemoryStore([project]);
    const orphan = `orphan-${project}`;
    const orphansRunning = async () => {
      const [row] = await rows(
        "SELECT count() AS n FROM system.processes WHERE Settings['log_comment'] = {c:String}",
        { c: orphan },
      );
      return Number(row.n);
    };
    const until = async (done: () => Promise<boolean>) => {
      const deadline = Date.now() + 15_000;
      while (!(await done())) {
        if (Date.now() > deadline) throw new Error("timed out waiting for the orphaned INSERT");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    type Command = Parameters<ClickHouseClient["command"]>[0];
    const withCommand = (command: (params: Command) => Promise<unknown>) =>
      new Proxy(rollup, {
        get: (target, key) =>
          key === "command" ? command : Reflect.get(target, key, target).bind?.(target),
      }) as ClickHouseClient;

    // The first ingest: its INSERT for September, the first month it computes,
    // takes a few seconds, and the process is gone while ClickHouse runs it.
    let gone = false;
    let orphaned: Promise<unknown> = Promise.resolve();
    const dying = withCommand(async (params) => {
      if (gone) throw new Error("the process is gone");
      const head = "INSERT INTO stats_daily_stage";
      if (!params.query.trimStart().startsWith(head)) return rollup.command(params);
      gone = true;
      const select = params.query.trimStart().slice(head.length);
      orphaned = rollup
        .command({
          ...params,
          query: `${head} SELECT * FROM (${select}) WHERE sleepEachRow(0.3) = 0`,
          clickhouse_settings: {
            ...params.clickhouse_settings,
            log_comment: orphan,
            max_threads: 1,
            function_sleep_max_microseconds_per_block: "0",
          },
        })
        .catch(() => {});
      await until(async () => (await orphansRunning()) === 1);
      throw new Error("the process is gone");
    });
    await new StatsJob({ clickhouse: dying, store, logger: silent }).runIfDue(NOW);
    expect(store.failures.get("stats_daily")).toBe("the process is gone");
    expect(await orphansRunning()).toBe(1);

    // The next ingest, in the order that used to count twice: the orphan's
    // rows arrive after this run's TRUNCATE and before its swap.
    const next = withCommand(async (params) => {
      const result = await rollup.command(params);
      if (params.query.startsWith("TRUNCATE TABLE stats_daily_stage")) {
        await until(async () => (await orphansRunning()) === 0);
      }
      return result;
    });
    const report = await new StatsJob({ clickhouse: next, store, logger: silent }).runIfDue(NOW);
    await orphaned;

    expect(report?.tables.every((t) => t.status === "done")).toBe(true);
    const total = await rows(
      "SELECT count() AS cells, sum(events) AS n FROM stats_daily WHERE project_id = {p:String} AND slice = 'total'",
      { p: project },
    );
    expect({ cells: Number(total[0].cells), events: Number(total[0].n) }).toEqual({
      cells: 2,
      events: 2,
    });
  });

  it("does nothing while another instance holds the lock", async () => {
    const store = new MemoryStore([project]);
    store.locked = true;
    expect(await job(store).runIfDue(NOW)).toBeNull();
  });

  it("counts users by one key: own user_id, the session's first identified user, the subject's, else subject_id (#89, #145)", async () => {
    const other = `p-${randomUUID().slice(0, 8)}`;
    const identify = (p: string, ts: string, user: string, session: string) =>
      event(p, ts, {
        event_type: "identify",
        event_name: null,
        user_id: user,
        session_id: session,
      });
    await insert([
      // One person before and after identify(): counted once.
      event(project, "2026-10-02 09:00:00.000", { subject_id: "subA", session_id: "s1" }),
      event(project, "2026-10-02 09:05:00.000", {
        subject_id: "subA",
        user_id: "anna",
        session_id: "s1",
      }),
      event(project, "2026-10-02 09:10:00.000", { user_id: "anna", session_id: "s2" }),
      // Someone the app never identifies, known by subject_id.
      event(project, "2026-10-02 10:00:00.000", { subject_id: "subB", session_id: "s3" }),
      // Empty user_id and no subject: not a person.
      event(project, "2026-10-02 11:00:00.000", { user_id: "", session_id: "s4" }),
      // #145, no subject (not ChatGPT): erin identified on one instance the
      // evening before; the conversation went on on another instance, which
      // stamps no user_id. erin is active on the 2nd.
      identify(project, "2026-10-01 23:00:00.000", "erin", "s5"),
      event(project, "2026-10-01 23:00:00.001", { user_id: "erin", session_id: "s5" }),
      event(project, "2026-10-02 08:00:00.000", { session_id: "s5" }),
      // fred: both instances on the 2nd — one individual, not fred plus s7.
      identify(project, "2026-10-02 12:00:00.000", "fred", "s7"),
      event(project, "2026-10-02 12:00:00.001", { user_id: "fred", session_id: "s7" }),
      event(project, "2026-10-02 12:05:00.000", { session_id: "s7" }),
      // The same session id identified in another project of the run: never
      // mapped here.
      identify(other, "2026-10-02 07:00:00.000", "dina", "s6"),
      event(project, "2026-10-02 07:30:00.000", { session_id: "s6" }),
      // No session: the identify counts for jon by its own user_id, the call
      // for nobody.
      identify(project, "2026-10-02 13:00:00.000", "jon", ""),
      event(project, "2026-10-02 13:01:00.000", { session_id: "" }),
      // Two instances accepted different ids for s8: its unstamped call is
      // gus's, the first — gus is active on the 2nd through it alone.
      identify(project, "2026-10-01 22:00:00.000", "gus", "s8"),
      identify(project, "2026-10-02 14:30:00.000", "hal", "s8"),
      event(project, "2026-10-02 15:00:00.000", { session_id: "s8" }),
      // An identify with an empty id first (the SDK accepts it), then kai on
      // the same session state: s9's call on the 2nd is kai's, and kai is
      // active that day through it alone (review round 2).
      identify(project, "2026-09-30 10:00:00.000", "", "s9"),
      identify(project, "2026-10-01 10:00:00.000", "kai", "s9"),
      event(project, "2026-10-02 16:00:00.000", { session_id: "s9" }),
    ]);
    await job(new MemoryStore([project, other])).runIfDue(NOW);

    const stats = await rows(
      "SELECT dau FROM stats_users_daily WHERE project_id = {p:String} AND day = '2026-10-02'",
      { p: project },
    );
    // Tier 1: a pinned copy of the dashboard's key (keyedEvents() in
    // packages/dashboard/lib/queries/users.ts; this package cannot import it),
    // straight from events, must agree with tier 2. Keep it in step by hand.
    const tier1 = await rows(
      `WITH session_map AS (
         SELECT session_id AS stitched_session,
                argMin(assumeNotNull(user_id), (timestamp, event_id)) AS session_user_id
         FROM events
         WHERE project_id = {p:String} AND event_type = 'identify'
           AND user_id IS NOT NULL AND user_id != '' AND session_id != ''
           AND ifNull(session_source, '') != 'per_request'
         GROUP BY stitched_session),
       stitch AS (
         SELECT assumeNotNull(subject_id) AS stitched_subject,
                argMax(assumeNotNull(user_id), timestamp) AS mapped_user_id
         FROM events
         WHERE project_id = {p:String} AND subject_id IS NOT NULL AND subject_id != ''
           AND user_id IS NOT NULL AND user_id != ''
         GROUP BY stitched_subject)
       SELECT uniqExact(coalesce(nullIf(e.user_id, ''), nullIf(m.session_user_id, ''),
                                 nullIf(s.mapped_user_id, ''), nullIf(e.subject_id, ''))) AS dau
       FROM events AS e
       LEFT JOIN session_map AS m ON m.stitched_session = e.session_id
       LEFT JOIN stitch AS s ON s.stitched_subject = ifNull(e.subject_id, '')
       WHERE e.project_id = {p:String} AND toDate(e.timestamp) = '2026-10-02'`,
      { p: project },
    );
    const total = await rows(
      `SELECT individuals FROM stats_daily WHERE project_id = {p:String} AND slice = 'total'
       AND day = '2026-10-02' AND event_type = 'tool_call'`,
      { p: project },
    );
    expect({
      dau: Number(stats[0].dau),
      tier1: Number(tier1[0].dau),
      individuals: Number(total[0].individuals),
    }).toEqual({
      // anna, subB, erin, fred, jon, gus, hal, kai.
      dau: 8,
      tier1: 8,
      // individuals in stats_daily falls back to the session for nobody-cells:
      // anna, subB, erin, fred, gus, kai and the unidentified sessions s4 and s6.
      individuals: 8,
    });
  });

  it("never maps a per_request session: one caller's identify keys nobody else's events, as on the dashboard (#144)", async () => {
    // A long-lived MCP SDK v1 1.24/1.25 server that reuses one stateless
    // transport puts every key-less caller into one per_request session:
    // ann identifies on the 1st, two other callers' calls follow on the 2nd.
    await insert([
      event(project, "2026-10-01 09:00:00.000", {
        event_type: "identify",
        event_name: null,
        user_id: "ann",
        session_id: "pr-shared",
        session_source: "per_request",
      }),
      event(project, "2026-10-02 09:00:00.000", {
        session_id: "pr-shared",
        session_source: "per_request",
      }),
      event(project, "2026-10-02 09:05:00.000", {
        session_id: "pr-shared",
        session_source: "per_request",
      }),
      // A keyed conversation is mapped as before.
      event(project, "2026-10-01 10:00:00.000", {
        event_type: "identify",
        event_name: null,
        user_id: "bea",
        session_id: "conv-bea",
        session_source: "custom",
      }),
      event(project, "2026-10-02 10:00:00.000", {
        session_id: "conv-bea",
        session_source: "custom",
      }),
    ]);
    await job(new MemoryStore([project])).runIfDue(NOW);

    const dau = await rows(
      "SELECT dau FROM stats_users_daily WHERE project_id = {p:String} AND day = '2026-10-02'",
      { p: project },
    );
    const calls = await rows(
      `SELECT events, individuals FROM stats_daily WHERE project_id = {p:String} AND slice = 'total'
       AND day = '2026-10-02' AND event_type = 'tool_call'`,
      { p: project },
    );
    // The same pinned copy of the dashboard's key as above, per_request rule included.
    const tier1 = await rows(
      `WITH session_map AS (
         SELECT session_id AS stitched_session,
                argMin(assumeNotNull(user_id), (timestamp, event_id)) AS session_user_id
         FROM events
         WHERE project_id = {p:String} AND event_type = 'identify'
           AND user_id IS NOT NULL AND user_id != '' AND session_id != ''
           AND ifNull(session_source, '') != 'per_request'
         GROUP BY stitched_session)
       SELECT uniqExact(coalesce(nullIf(e.user_id, ''), nullIf(m.session_user_id, ''))) AS dau
       FROM events AS e
       LEFT JOIN session_map AS m ON m.stitched_session = e.session_id
       WHERE e.project_id = {p:String} AND toDate(e.timestamp) = '2026-10-02'`,
      { p: project },
    );
    expect({
      dau: Number(dau[0].dau),
      tier1: Number(tier1[0].dau),
      calls: calls.map((r) => [Number(r.events), Number(r.individuals)]),
    }).toEqual({
      // bea only: the per_request calls are nobody's, not ann's.
      dau: 1,
      tier1: 1,
      calls: [[3, 1]],
    });
  });

  it("writes no period or cohort that begins before the first stored event", async () => {
    // What the raw data cannot support must not be frozen as final. After the
    // TTL grew from 90 days to 13 months (0013), the first backfill saw a few
    // months of events — yet Q3 and the year begin long before them, and a
    // month is never recomputed once its raw data is gone.
    const user = (id: string, ts: string) => event(project, ts, { user_id: id });
    await insert([
      user("u1", "2026-07-16 10:00:00.000"), // the earliest event still stored
      user("u1", "2026-08-05 10:00:00.000"),
      user("u2", "2026-08-20 10:00:00.000"),
      user("u3", "2026-09-10 10:00:00.000"),
    ]);
    await job(new MemoryStore([project])).runIfDue(NOW);

    const periods = await rows(
      `SELECT period, toString(period_start) AS start, users FROM stats_users_periods
       WHERE project_id = {p:String} AND period != 'week' ORDER BY period, start`,
      { p: project },
    );
    // Not July and not Q3 (both begin before July 16); Q4 and 2026 are still open.
    expect(periods.map((r) => [r.period, r.start, Number(r.users)])).toEqual([
      ["month", "2026-08-01", 2],
      ["month", "2026-09-01", 1],
    ]);

    const cohorts = await rows(
      `SELECT toString(cohort_month) AS cohort, toString(activity_month) AS month, users
       FROM stats_cohorts WHERE project_id = {p:String} ORDER BY month, cohort`,
      { p: project },
    );
    // u1's July cohort is left out: first seen in the month the data starts
    // in, so possibly seen before it. u2 (August) and u3 (September) count.
    expect(cohorts.map((r) => [r.cohort, r.month, Number(r.users)])).toEqual([
      ["2026-08-01", "2026-08-01", 1],
      ["2026-09-01", "2026-09-01", 1],
    ]);
  });

  it("admits only registered tools and common names into event_name; the rest is '(other)'", async () => {
    await getClient().insert({
      table: "tool_registry",
      values: [
        {
          project_id: project,
          tool_name: "search",
          registered_at: "2026-10-01 00:00:00.000",
          updated_at: "2026-10-01 00:00:00.000",
        },
      ],
      format: "JSONEachRow",
    });
    const common = Array.from({ length: 5 }, (_, i) =>
      event(project, "2026-10-02 12:00:00.000", {
        event_type: "track",
        event_name: "checkout_started",
        user_id: `u${i}`,
      }),
    );
    await insert([
      event(project, "2026-10-02 10:00:00.000", { user_id: "solo" }), // registered tool, 1 person
      event(project, "2026-10-02 11:00:00.000", {
        event_type: "track",
        event_name: "note jane doe 1999",
        user_id: "solo",
      }),
      ...common,
    ]);
    await job(new MemoryStore([project])).runIfDue(NOW);

    const names = await rows(
      "SELECT DISTINCT event_name FROM stats_daily WHERE project_id = {p:String} AND slice = 'tool' ORDER BY event_name",
      { p: project },
    );
    expect(names.map((r) => r.event_name)).toEqual(["(other)", "checkout_started", "search"]);
  });

  it("skips projects that no longer exist in Postgres, and drops their recomputed months", async () => {
    const deleted = `p-gone-${randomUUID().slice(0, 8)}`;
    await insert([
      event(project, "2026-10-02 10:00:00.000"),
      event(deleted, "2026-10-02 10:00:00.000"),
    ]);
    await job(new MemoryStore([project, deleted])).runIfDue(NOW);
    const before = await rows(
      "SELECT count() AS n FROM stats_daily WHERE project_id = {p:String}",
      { p: deleted },
    );
    expect(Number(before[0].n)).toBeGreaterThan(0);

    // The project is deleted in Postgres; the next run must not keep or recreate it.
    await job(new MemoryStore([project])).runIfDue(new Date("2026-10-15T03:00:00Z"));
    const after = await rows("SELECT count() AS n FROM stats_daily WHERE project_id = {p:String}", {
      p: deleted,
    });
    expect(Number(after[0].n)).toBe(0);
  });

  it("counts connection rows as distinct sessions: one per session, however many processes reported it (#142)", async () => {
    // Two instances of a stateless fleet served one conversation: each
    // emitted its own connection event (random id, own timestamp).
    await insert([
      event(project, "2026-10-02 10:00:00.000", {
        event_type: "connection",
        event_name: null,
        session_id: "s-fleet",
        platform: "chatgpt",
        client_name: "openai-mcp",
      }),
      event(project, "2026-10-02 10:05:00.000", {
        event_type: "connection",
        event_name: null,
        session_id: "s-fleet",
        platform: "chatgpt",
        client_name: "openai-mcp",
      }),
      event(project, "2026-10-02 10:01:00.000", { session_id: "s-fleet" }),
      event(project, "2026-10-02 10:06:00.000", { session_id: "s-fleet" }),
    ]);
    await job(new MemoryStore([project])).runIfDue(NOW);
    const cells = await rows(
      "SELECT slice, event_type, events, individuals FROM stats_daily WHERE project_id = {p:String} AND slice IN ('total', 'client') ORDER BY slice, event_type",
      { p: project },
    );
    expect(
      cells.map((r) => [r.slice, r.event_type, Number(r.events), Number(r.individuals)]),
    ).toEqual([
      ["client", "connection", 1, 1],
      ["client", "tool_call", 2, 1],
      ["total", "connection", 1, 1],
      ["total", "tool_call", 2, 1],
    ]);
  });

  it("a per-request event without a user key is nobody: five calls of one name are 0 individuals and the name is not admitted (#144)", async () => {
    // One person on a per-request host whose client sends no session key:
    // a new per_request session for every call.
    await insert(
      Array.from({ length: 5 }, (_, i) =>
        event(project, `2026-10-02 10:0${i}:00.000`, {
          event_type: "track",
          event_name: "note jane doe 1999",
          session_id: `s-per-request-${i}`,
          session_source: "per_request",
        }),
      ),
    );
    await job(new MemoryStore([project])).runIfDue(NOW);

    const total = await rows(
      "SELECT events, individuals FROM stats_daily WHERE project_id = {p:String} AND slice = 'total' AND event_type = 'track'",
      { p: project },
    );
    expect(total.map((r) => [Number(r.events), Number(r.individuals)])).toEqual([[5, 0]]);
    const names = await rows(
      "SELECT DISTINCT event_name FROM stats_daily WHERE project_id = {p:String} AND slice = 'tool'",
      { p: project },
    );
    expect(names.map((r) => r.event_name)).toEqual(["(other)"]);
  });

  it("a per-request session's widget rows are nobody too once the widget stamps the source; an older widget's count as before (#144 review round 1)", async () => {
    // The review's probe: five one-call sessions on a per-request host, no
    // user key, each with a widget that tracks a free-text name. `labelled`:
    // a 0.5.4 widget, which stamps the server session's source; `older`: a
    // widget before 0.5.4, which sends none.
    const labelled = project;
    const older = `${project}-old`;
    const rowsFor = (p: string, widgetSource: string | undefined) =>
      Array.from({ length: 5 }, (_, i) => [
        event(p, `2026-10-02 10:0${i}:00.000`, {
          session_id: `s-pr-widget-${i}`,
          session_source: "per_request",
        }),
        event(p, `2026-10-02 10:0${i}:30.000`, {
          event_type: "track",
          event_name: "note jane doe 1999",
          source: "widget",
          session_id: `s-pr-widget-${i}`,
          ...(widgetSource ? { session_source: widgetSource } : {}),
        }),
      ]).flat();
    await insert([...rowsFor(labelled, "per_request"), ...rowsFor(older, undefined)]);
    await job(new MemoryStore([labelled, older])).runIfDue(NOW);

    const track = async (p: string) =>
      (
        await rows(
          "SELECT events, individuals FROM stats_daily WHERE project_id = {p:String} AND slice = 'total' AND event_type = 'track'",
          { p },
        )
      ).map((r) => [Number(r.events), Number(r.individuals)]);
    const names = async (p: string) =>
      (
        await rows(
          "SELECT DISTINCT event_name FROM stats_daily WHERE project_id = {p:String} AND slice = 'tool' ORDER BY event_name",
          { p },
        )
      ).map((r) => r.event_name);

    expect(await track(labelled)).toEqual([[5, 0]]);
    expect(await names(labelled)).toEqual(["(other)"]);
    // The widget rows of an SDK before 0.5.4 carry no source and count as
    // before: five individuals, the name admitted (documented).
    expect(await track(older)).toEqual([[5, 5]]);
    expect(await names(older)).toEqual(["(other)", "note jane doe 1999"]);
  });

  it("per-request connection rows are no session cell; keyed and older (NULL) rows count as before (#144)", async () => {
    await insert([
      // A per-request host: one connection row per process per client, under
      // the session of whichever call came first.
      event(project, "2026-10-02 10:00:00.000", {
        event_type: "connection",
        event_name: null,
        session_id: "s-pr-1",
        session_source: "per_request",
        platform: "cursor",
        client_name: "cursor",
      }),
      event(project, "2026-10-02 10:00:01.000", {
        session_id: "s-pr-1",
        session_source: "per_request",
      }),
      event(project, "2026-10-02 10:00:02.000", {
        session_id: "s-pr-2",
        session_source: "per_request",
      }),
      // A keyed session, and one from an SDK before 0.5.4.
      event(project, "2026-10-02 11:00:00.000", {
        event_type: "connection",
        event_name: null,
        session_id: "s-keyed",
        session_source: "custom",
      }),
      event(project, "2026-10-02 11:00:01.000", {
        session_id: "s-keyed",
        session_source: "custom",
      }),
      event(project, "2026-10-02 12:00:00.000", {
        event_type: "connection",
        event_name: null,
        session_id: "s-old",
      }),
      event(project, "2026-10-02 12:00:01.000", { session_id: "s-old" }),
    ]);
    await job(new MemoryStore([project])).runIfDue(NOW);

    const cells = await rows(
      "SELECT slice, event_type, platform, events, individuals FROM stats_daily WHERE project_id = {p:String} AND slice IN ('total', 'client') ORDER BY slice, event_type, platform",
      { p: project },
    );
    expect(
      cells.map((r) => [
        r.slice,
        r.event_type,
        r.platform,
        Number(r.events),
        Number(r.individuals),
      ]),
    ).toEqual([
      ["client", "connection", "", 2, 2],
      ["client", "tool_call", "", 4, 2],
      ["total", "connection", "", 2, 2],
      ["total", "tool_call", "", 4, 2],
    ]);
  });

  it("tool_registry: a tool reported by several processes is one row under FINAL, the latest report (#142)", async () => {
    await getClient().insert({
      table: "tool_registry",
      values: [
        {
          project_id: project,
          tool_name: "search",
          description: "first process",
          registered_at: "2026-10-01 00:00:00.000",
          updated_at: "2026-10-01 00:00:00.000",
        },
        {
          project_id: project,
          tool_name: "search",
          description: "second process",
          registered_at: "2026-10-01 00:00:05.000",
          updated_at: "2026-10-01 00:00:05.000",
        },
      ],
      format: "JSONEachRow",
    });
    const registry = await rows(
      "SELECT tool_name, description FROM tool_registry FINAL WHERE project_id = {p:String}",
      { p: project },
    );
    expect(registry).toEqual([{ tool_name: "search", description: "second process" }]);
  });

  describe("per-project retention (#93)", () => {
    it("deletes old raw events after aggregating them, in one statement, and keeps the statistics", async () => {
      const short = `p-short-${randomUUID().slice(0, 8)}`;
      const full = `p-full-${randomUUID().slice(0, 8)}`;
      await insert([
        event(short, "2026-06-20 10:00:00.000"),
        event(short, "2026-07-20 10:00:00.000"),
        event(short, "2026-08-10 10:00:00.000"),
        event(short, "2026-08-20 10:00:00.000"),
        event(short, "2026-09-20 10:00:00.000"),
        event(short, "2026-10-05 10:00:00.000"),
        event(full, "2026-06-20 10:00:00.000"),
      ]);
      const store = new MemoryStore([short, full]);
      store.retention.set(short, 2);

      const deletes: string[] = [];
      const spying = {
        query: rollup.query.bind(rollup),
        command: (params: Parameters<ClickHouseClient["command"]>[0]) => {
          if (params.query.startsWith("ALTER TABLE events DELETE")) deletes.push(params.query);
          return rollup.command(params);
        },
      } as unknown as ClickHouseClient;
      const run = () => new StatsJob({ clickhouse: spying, store, logger: silent });

      const report = await run().runIfDue(NOW);
      expect(report?.retention).toMatchObject({ status: "done", projects: 1 });
      expect(deletes).toHaveLength(1);

      // Raw events older than 2 months before NOW (2026-08-14 03:00) are gone,
      // and only for the project that keeps 2 months.
      const raw = await rows(
        "SELECT project_id, toString(toDate(timestamp)) AS d FROM events WHERE project_id IN ({a:String}, {b:String}) ORDER BY project_id, d",
        { a: short, b: full },
      );
      expect(raw.filter((r) => r.project_id === short).map((r) => r.d)).toEqual([
        "2026-08-20",
        "2026-09-20",
        "2026-10-05",
      ]);
      expect(raw.filter((r) => r.project_id === full).map((r) => r.d)).toEqual(["2026-06-20"]);

      // Everything was aggregated before the delete.
      const monthly = async () =>
        rows(
          `SELECT toString(toStartOfMonth(day)) AS m, sum(events) AS n FROM stats_daily
           WHERE project_id = {p:String} AND slice = 'total' GROUP BY m ORDER BY m`,
          { p: short },
        );
      const before = await monthly();
      expect(before.map((r) => [r.m, Number(r.n)])).toEqual([
        ["2026-06-01", 1],
        ["2026-07-01", 1],
        ["2026-08-01", 2],
        ["2026-09-01", 1],
        ["2026-10-01", 1],
      ]);

      // The next day: previous and current month are recomputed from the raw
      // events still there; August is frozen. No month's statistics change.
      const next = await run().runIfDue(new Date("2026-10-15T03:00:00Z"));
      expect(next?.retention.status).toBe("done");
      expect(await monthly()).toEqual(before);
    }, 60_000);

    it("leaves every statistics table unchanged across the delete, look-back measures included", async () => {
      // The issue's acceptance test, for all four tables. stats_daily reads
      // only its month; the other three look back — 29 days (WAU/MAU), up to
      // a year (quarter/year users), all history (cohort first-seen). Without
      // a floor, the day-2 recompute of September reads fewer events than
      // day 1 did, and its numbers drift.
      const short = `p-short-${randomUUID().slice(0, 8)}`;
      const user = (id: string, ts: string) => event(short, ts, { user_id: id });
      await insert([
        user("u1", "2026-06-10 10:00:00.000"), // first seen in June
        user("u1", "2026-08-10 10:00:00.000"), // deleted on day 1
        user("u1", "2026-09-20 10:00:00.000"),
        user("u2", "2026-08-20 10:00:00.000"),
        user("u2", "2026-09-05 10:00:00.000"),
        user("u3", "2026-07-15 10:00:00.000"), // only in Q3's deleted part
        user("u4", "2026-09-02 10:00:00.000"),
        user("u4", "2026-10-02 10:00:00.000"),
      ]);
      const store = new MemoryStore([short]);
      store.retention.set(short, 2);

      const snapshot = async () => {
        const out: Record<string, unknown[]> = {};
        for (const t of [
          "stats_daily",
          "stats_users_daily",
          "stats_users_periods",
          "stats_cohorts",
        ]) {
          out[t] = await rows(`SELECT * FROM ${t} WHERE project_id = {p:String} ORDER BY ALL`, {
            p: short,
          });
        }
        return out;
      };

      const day1 = await job(store).runIfDue(NOW);
      expect(day1?.retention.status).toBe("done");
      const afterDay1 = await snapshot();
      const day2 = await job(store).runIfDue(new Date("2026-10-15T03:00:00Z"));
      expect(day2?.tables.every((t) => t.status === "done")).toBe(true);
      // Every row day 1 wrote is unchanged; day 2 only adds the day that
      // closed in between (2026-10-14).
      const afterDay2 = await snapshot();
      const added = afterDay2.stats_users_daily.filter(
        (r) => (r as { day: string }).day === "2026-10-14",
      );
      expect(added).toHaveLength(1);
      expect({
        ...afterDay2,
        stats_users_daily: afterDay2.stats_users_daily.filter((r) => !added.includes(r)),
      }).toEqual(afterDay1);

      // What a 2-month window can honestly say about September (floor =
      // 2026-09-01): MAU counts only retained days; Q3 began before the
      // floor, so it has no distinct-user figure; and no September cohort,
      // because "first seen in September" cannot be told apart from "seen
      // before and deleted".
      const sep5 = afterDay1.stats_users_daily.find(
        (r) => (r as { day: string }).day === "2026-09-05",
      ) as { mau: string | number } | undefined;
      expect(Number(sep5?.mau)).toBe(2); // u4 (Sep 2), u2 (Sep 5) — not u1's Aug 10
      expect(
        afterDay1.stats_users_periods.filter((r) => (r as { period: string }).period === "quarter"),
      ).toEqual([]);
      expect(
        afterDay1.stats_cohorts.filter(
          (r) => (r as { activity_month: string }).activity_month >= "2026-09-01",
        ),
      ).toEqual([]);
    }, 60_000);

    it("deletes nothing when the aggregation failed in that run", async () => {
      const short = `p-short-${randomUUID().slice(0, 8)}`;
      await insert([
        event(short, "2026-06-20 10:00:00.000"),
        event(short, "2026-10-05 10:00:00.000"),
      ]);
      const store = new MemoryStore([short]);
      store.retention.set(short, 2);
      const failing = {
        query: rollup.query.bind(rollup),
        command: (params: Parameters<ClickHouseClient["command"]>[0]) => {
          if (params.query.includes("INSERT INTO stats_cohorts_stage")) {
            return Promise.reject(new Error("simulated failure"));
          }
          return rollup.command(params);
        },
      } as unknown as ClickHouseClient;

      const report = await new StatsJob({ clickhouse: failing, store, logger: silent }).runIfDue(
        NOW,
      );
      expect(report?.tables.find((t) => t.table === "stats_cohorts")?.status).toBe("failed");
      expect(report?.retention.status).toBe("skipped");
      const raw = await rows("SELECT count() AS n FROM events WHERE project_id = {p:String}", {
        p: short,
      });
      expect(Number(raw[0].n)).toBe(2);
    }, 60_000);

    it("needs no statement when every project keeps the platform window", async () => {
      await insert([event(project, "2026-10-05 10:00:00.000")]);
      const report = await job(new MemoryStore([project])).runIfDue(NOW);
      expect(report?.retention).toMatchObject({ status: "not-needed", projects: 0 });
    }, 60_000);
  });
});
