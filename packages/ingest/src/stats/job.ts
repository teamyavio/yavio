import type { ClickHouseClient, ClickHouseSettings } from "@clickhouse/client";
import { platformValues } from "@yavio/shared/platform";
import { monthsToProcess, partitionId, ranToday, utcDay } from "./months.js";
import { addMonths } from "./months.js";
import {
  EARLIEST_MONTH,
  VOCAB_MIN_INDIVIDUALS,
  VOCAB_TOP_N,
  retentionDelete,
  retentionFloors,
  statsCohortsInsert,
  statsDailyInsert,
  statsUsersDailyInsert,
  statsUsersPeriodsInsert,
} from "./queries.js";
import type { StatsJobSession, StatsJobStore } from "./store.js";

/** The stats tables, each with the INSERT that fills its stage for one month. */
export const STATS_TABLES: ReadonlyArray<{ table: string; insert: (stage: string) => string }> = [
  { table: "stats_daily", insert: statsDailyInsert },
  { table: "stats_users_daily", insert: statsUsersDailyInsert },
  { table: "stats_users_periods", insert: statsUsersPeriodsInsert },
  { table: "stats_cohorts", insert: statsCohortsInsert },
];

interface Logger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export interface StatsJobOptions {
  /** ClickHouse as yavio_rollup. */
  clickhouse: ClickHouseClient;
  store: StatsJobStore;
  logger: Logger;
  /** How often to check whether today's run is due (default 1 h). */
  checkIntervalMs?: number;
  /** Delay of the first check after start (default 1 min). */
  initialDelayMs?: number;
}

export interface TableReport {
  table: string;
  months: string[];
  status: "done" | "skipped" | "failed";
  error?: string;
}

/**
 * How long ClickHouse may take to stop a statement an earlier run left behind
 * before it refuses the new one. It stops between blocks, normally at once.
 */
const REPLACE_STATEMENT_MAX_WAIT_MS = 60_000;

/**
 * What every statement on a table's stage is sent with (#203).
 *
 * ClickHouse finishes an INSERT ... SELECT whose client is gone, so a run cut
 * off by a deploy or a crash can still be filling the stage when the next run
 * starts — and its rows would land after that run's TRUNCATE, counting the
 * month twice. With one fixed query_id per table and replace_running_query,
 * the server stops such a statement and waits for its end before it starts
 * ours. If it cannot, ours fails with QUERY_WITH_SAME_ID_IS_ALREADY_RUNNING:
 * the table keeps its old month and the next check tries again.
 *
 * KILL QUERY would do the same, but yavio_rollup would need to read
 * system.processes for it, which holds every user's query text.
 */
function stageStatement(table: string): {
  query_id: string;
  clickhouse_settings: ClickHouseSettings;
} {
  return {
    query_id: `yavio-stats-${table}`,
    clickhouse_settings: {
      replace_running_query: 1,
      replace_running_query_max_wait_ms: REPLACE_STATEMENT_MAX_WAIT_MS,
    },
  };
}

/** Run-state key of the per-project retention delete (#93). */
export const RETENTION_JOB = "retention_delete";

export interface RetentionReport {
  status: "done" | "skipped" | "failed" | "not-needed";
  /** Projects keeping less than the platform window. */
  projects: number;
  error?: string;
}

/** Outcome of one run; null means another instance held the lock. */
export type RunReport = { tables: TableReport[]; retention: RetentionReport } | null;

/**
 * The anonymous-statistics job (#85, step 3).
 *
 * Once a day (UTC), under a Postgres advisory lock so only one ingest instance
 * runs it, every stats table is recomputed for the previous and the current
 * month, plus every month since its last successful run (backfill on the
 * first run). Per month and table:
 *   1. TRUNCATE the stage table;
 *   2. INSERT into the stage from events FINAL, LIMIT 1 BY event_id;
 *   3. ALTER TABLE ... REPLACE PARTITION <month> FROM the stage.
 * That is atomic and idempotent: a failed or repeated run leaves either the
 * old or the new month, never a mix. A statement that an earlier run left
 * running on the server is stopped first (stageStatement). Projects that no
 * longer exist in Postgres are skipped, so the job cannot resurrect deleted data.
 *
 * Afterwards, if every table succeeded, it applies per-project retention
 * (#93): one delete for all projects keeping less than 13 months. Their
 * statistics read only from a fixed floor per month (retentionFloors), so the
 * delete never changes a month the job still recomputes.
 */
export class StatsJob {
  private timer: ReturnType<typeof setInterval> | null = null;
  private startTimer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<RunReport> | null = null;

  constructor(private readonly options: StatsJobOptions) {}

  start(): void {
    const { checkIntervalMs = 60 * 60 * 1000, initialDelayMs = 60 * 1000 } = this.options;
    const tick = () => {
      this.runIfDue().catch((err) =>
        this.options.logger.error({ err }, "Statistics job failed to run"),
      );
    };
    this.startTimer = setTimeout(tick, initialDelayMs);
    this.timer = setInterval(tick, checkIntervalMs);
  }

  stop(): void {
    if (this.startTimer) clearTimeout(this.startTimer);
    if (this.timer) clearInterval(this.timer);
    this.startTimer = null;
    this.timer = null;
  }

  /** Run every table whose statistics have not run today. Never overlaps itself. */
  async runIfDue(now: Date = new Date()): Promise<RunReport> {
    if (this.running) return this.running;
    this.running = this.options.store.withLock((session) => this.run(session, now));
    try {
      return await this.running;
    } finally {
      this.running = null;
    }
  }

  private async run(
    session: StatsJobSession,
    now: Date,
  ): Promise<{ tables: TableReport[]; retention: RetentionReport }> {
    const { logger } = this.options;
    const projectRetention = await session.listProjects();
    const projects = projectRetention.map((p) => p.id);
    if (projects.length === 0) {
      // Nothing to compute — and replacing partitions with an empty result
      // would erase statistics, so do not mark anything as done.
      return {
        tables: STATS_TABLES.map((t) => ({ table: t.table, months: [], status: "skipped" })),
        retention: { status: "skipped", projects: 0 },
      };
    }
    const { earliest, dataStart } = await this.dataRange(projects);
    const tables: TableReport[] = [];

    for (const { table, insert } of STATS_TABLES) {
      const lastSuccess = await session.getLastSuccess(table);
      if (ranToday(lastSuccess, now)) {
        tables.push({ table, months: [], status: "skipped" });
        continue;
      }
      const months = monthsToProcess(lastSuccess, now, earliest);
      try {
        for (const month of months) {
          await this.rollupMonth(table, insert, month, projectRetention, dataStart, now);
        }
        await session.recordSuccess(table, now);
        tables.push({ table, months, status: "done" });
        logger.info({ table, months }, "Statistics computed");
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await session.recordFailure(table, now, message.slice(0, 2_000));
        tables.push({ table, months, status: "failed", error: message });
        logger.error({ table, months, err }, "Statistics job failed for a table");
      }
    }
    const retention = await this.applyRetention(session, projectRetention, tables, now);
    return { tables, retention };
  }

  /**
   * Per-project retention (#93), once a day and only after every stats table
   * has been aggregated today — so a month is always aggregated, catch-up
   * included, before any of its raw events are deleted. A run with a failed
   * table deletes nothing; the next one tries again.
   */
  private async applyRetention(
    session: StatsJobSession,
    projectRetention: ReadonlyArray<{ id: string; retentionMonths: number }>,
    tables: TableReport[],
    now: Date,
  ): Promise<RetentionReport> {
    const statement = retentionDelete(projectRetention, now);
    const affected = projectRetention.filter((p) => p.retentionMonths < 13).length;
    if (tables.some((t) => t.status === "failed")) {
      return { status: "skipped", projects: affected, error: "aggregation failed in this run" };
    }
    if (ranToday(await session.getLastSuccess(RETENTION_JOB), now)) {
      return { status: "skipped", projects: affected };
    }
    try {
      if (statement) {
        await this.options.clickhouse.command({
          query: statement.query,
          query_params: statement.params,
        });
      }
      await session.recordSuccess(RETENTION_JOB, now);
      if (statement) {
        this.options.logger.info({ projects: affected }, "Per-project retention applied");
      }
      return { status: statement ? "done" : "not-needed", projects: affected };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await session.recordFailure(RETENTION_JOB, now, message.slice(0, 2_000));
      this.options.logger.error({ err }, "Per-project retention delete failed");
      return { status: "failed", projects: affected, error: message };
    }
  }

  private async rollupMonth(
    table: string,
    insert: (stage: string) => string,
    month: string,
    projectRetention: ReadonlyArray<{ id: string; retentionMonths: number }>,
    dataStart: string,
    now: Date,
  ): Promise<void> {
    const ch = this.options.clickhouse;
    const stage = `${table}_stage`;
    const { query_id, clickhouse_settings } = stageStatement(table);
    await ch.command({ query: `TRUNCATE TABLE ${stage}`, query_id, clickhouse_settings });
    await ch.command({
      query: insert(stage),
      query_id,
      query_params: {
        projects: projectRetention.map((p) => p.id),
        ...retentionFloors(projectRetention, month),
        platforms: [...platformValues],
        vocabMinIndividuals: VOCAB_MIN_INDIVIDUALS,
        vocabTopN: VOCAB_TOP_N,
        monthStart: month,
        nextMonthStart: addMonths(month, 1),
        today: utcDay(now),
        dataStart,
      },
      clickhouse_settings: { ...clickhouse_settings, async_insert: 0 },
    });
    await ch.command({
      query: `ALTER TABLE ${table} REPLACE PARTITION ${partitionId(month)} FROM ${stage}`,
      query_id,
      // ClickHouse 26.x refuses REPLACE PARTITION from an empty source, as a
      // guard against silently dropping data. Here an empty stage means the
      // month has no events for any existing project, so its statistics ARE
      // empty — e.g. after the last project with data in it was deleted.
      // Only months whose raw data still exists are ever recomputed.
      clickhouse_settings: {
        ...clickhouse_settings,
        allow_replace_partition_from_empty_source: 1,
      },
    });
  }

  /**
   * The first month with events (null when there are none) and the day the
   * stored data starts, which periods and cohorts are measured against.
   */
  private async dataRange(
    projects: string[],
  ): Promise<{ earliest: string | null; dataStart: string }> {
    const result = await this.options.clickhouse.query({
      query: EARLIEST_MONTH,
      query_params: { projects },
      format: "JSONEachRow",
    });
    const [row] = await result.json<{ month: string; data_start: string; n: string | number }>();
    if (!row || Number(row.n) === 0) return { earliest: null, dataStart: "1970-01-01" };
    return { earliest: row.month, dataStart: row.data_start };
  }
}
