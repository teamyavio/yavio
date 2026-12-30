import { fillTimeBuckets } from "@/lib/analytics/fill-buckets";
import { granularityToFunction } from "@/lib/analytics/format";
import type { Granularity } from "@/lib/analytics/validation";
import { queryAnalytics } from "@/lib/clickhouse/analytics-client";
import { countryFilter } from "./country-filter";
import { HAS_INTENT_SQL } from "./intents";
import { querySessionUsers } from "./session-users";
import type {
  CustomEventEntry,
  ErrorCategoryCount,
  IntentStatus,
  KPIResult,
  LatencyBucket,
  LatencyPercentilePoint,
  PlatformBreakdown,
  RecentIntent,
  TimeSeriesPoint,
  ToolInvocation,
  ToolRegistryEntry,
} from "./types";

interface QueryContext {
  workspaceId: string;
  projectId: string;
  from: string;
  to: string;
  platform?: string[];
}

function platformFilter(platform?: string[]): string {
  if (!platform || platform.length === 0) return "";
  return " AND platform IN ({platforms:Array(String)})";
}

function platformParams(platform?: string[]): Record<string, unknown> {
  if (!platform || platform.length === 0) return {};
  return { platforms: platform };
}

export async function queryToolDetailKPIs(ctx: QueryContext, tool: string): Promise<KPIResult[]> {
  const pf = platformFilter(ctx.platform);
  const periodMs = new Date(ctx.to).getTime() - new Date(ctx.from).getTime();
  const prevFrom = new Date(new Date(ctx.from).getTime() - periodMs)
    .toISOString()
    .replace("T", " ")
    .replace("Z", "");

  const rows = await queryAnalytics<Record<string, number>>({
    workspaceId: ctx.workspaceId,
    projectId: ctx.projectId,
    query: `
      SELECT
        countIf(timestamp >= {from:DateTime64(3)} AND timestamp < {to:DateTime64(3)}) AS totalCalls,
        countIf(timestamp >= {prevFrom:DateTime64(3)} AND timestamp < {from:DateTime64(3)}) AS prevTotalCalls,
        countIf(status = 'success' AND timestamp >= {from:DateTime64(3)} AND timestamp < {to:DateTime64(3)})
          / greatest(countIf(timestamp >= {from:DateTime64(3)} AND timestamp < {to:DateTime64(3)}), 1) AS successRate,
        countIf(status = 'success' AND timestamp >= {prevFrom:DateTime64(3)} AND timestamp < {from:DateTime64(3)})
          / greatest(countIf(timestamp >= {prevFrom:DateTime64(3)} AND timestamp < {from:DateTime64(3)}), 1) AS prevSuccessRate,
        avgIf(latency_ms, timestamp >= {from:DateTime64(3)} AND timestamp < {to:DateTime64(3)}) AS avgLatencyMs,
        avgIf(latency_ms, timestamp >= {prevFrom:DateTime64(3)} AND timestamp < {from:DateTime64(3)}) AS prevAvgLatencyMs,
        countIf(status = 'error' AND timestamp >= {from:DateTime64(3)} AND timestamp < {to:DateTime64(3)})
          / greatest(countIf(timestamp >= {from:DateTime64(3)} AND timestamp < {to:DateTime64(3)}), 1) AS errorRate,
        countIf(status = 'error' AND timestamp >= {prevFrom:DateTime64(3)} AND timestamp < {from:DateTime64(3)})
          / greatest(countIf(timestamp >= {prevFrom:DateTime64(3)} AND timestamp < {from:DateTime64(3)}), 1) AS prevErrorRate
      FROM events
      WHERE project_id = {projectId:String}
        AND event_type = 'tool_call'
        AND event_name = {tool:String}
        AND timestamp >= {prevFrom:DateTime64(3)} AND timestamp < {to:DateTime64(3)}
        ${pf}
    `,
    params: {
      projectId: ctx.projectId,
      tool,
      from: ctx.from,
      to: ctx.to,
      prevFrom,
      ...platformParams(ctx.platform),
    },
  });

  const r = rows[0] ?? {};
  return [
    {
      label: "Total Calls",
      value: r.totalCalls ?? 0,
      previousValue: r.prevTotalCalls,
      format: "number",
    },
    {
      label: "Success Rate",
      value: r.successRate ?? 0,
      previousValue: r.prevSuccessRate,
      format: "percent",
    },
    {
      label: "Avg Latency",
      value: r.avgLatencyMs ?? 0,
      previousValue: r.prevAvgLatencyMs,
      format: "latency",
    },
    {
      label: "Error Rate",
      value: r.errorRate ?? 0,
      previousValue: r.prevErrorRate,
      format: "percent",
    },
  ];
}

export async function queryToolCallVolume(
  ctx: QueryContext,
  tool: string,
  granularity: Granularity,
): Promise<TimeSeriesPoint[]> {
  const fn = granularityToFunction(granularity);
  const pf = platformFilter(ctx.platform);

  const rows = await queryAnalytics<TimeSeriesPoint>({
    workspaceId: ctx.workspaceId,
    projectId: ctx.projectId,
    query: `
      SELECT
        ${fn}(timestamp) AS bucket,
        count() AS value
      FROM events
      WHERE project_id = {projectId:String}
        AND event_type = 'tool_call'
        AND event_name = {tool:String}
        AND timestamp >= {from:DateTime64(3)} AND timestamp < {to:DateTime64(3)}
        ${pf}
      GROUP BY bucket
      ORDER BY bucket
    `,
    params: {
      projectId: ctx.projectId,
      tool,
      from: ctx.from,
      to: ctx.to,
      ...platformParams(ctx.platform),
    },
  });
  return fillTimeBuckets(rows, ctx.from, ctx.to, granularity, (bucket) => ({ bucket, value: 0 }));
}

export async function queryToolLatencyPercentiles(
  ctx: QueryContext,
  tool: string,
  granularity: Granularity,
): Promise<LatencyPercentilePoint[]> {
  const fn = granularityToFunction(granularity);
  const pf = platformFilter(ctx.platform);

  return queryAnalytics<LatencyPercentilePoint>({
    workspaceId: ctx.workspaceId,
    projectId: ctx.projectId,
    query: `
      SELECT
        ${fn}(timestamp) AS bucket,
        quantile(0.5)(latency_ms) AS p50,
        quantile(0.95)(latency_ms) AS p95,
        quantile(0.99)(latency_ms) AS p99
      FROM events
      WHERE project_id = {projectId:String}
        AND event_type = 'tool_call'
        AND event_name = {tool:String}
        AND latency_ms IS NOT NULL
        AND timestamp >= {from:DateTime64(3)} AND timestamp < {to:DateTime64(3)}
        ${pf}
      GROUP BY bucket
      ORDER BY bucket
    `,
    params: {
      projectId: ctx.projectId,
      tool,
      from: ctx.from,
      to: ctx.to,
      ...platformParams(ctx.platform),
    },
  });
}

export async function queryToolErrorCategories(
  ctx: QueryContext,
  tool: string,
): Promise<ErrorCategoryCount[]> {
  const pf = platformFilter(ctx.platform);

  const rows = await queryAnalytics<{ category: string; count: number }>({
    workspaceId: ctx.workspaceId,
    projectId: ctx.projectId,
    query: `
      SELECT
        coalesce(error_category, 'unknown') AS category,
        count() AS count
      FROM events
      WHERE project_id = {projectId:String}
        AND event_type = 'tool_call'
        AND event_name = {tool:String}
        AND status = 'error'
        AND timestamp >= {from:DateTime64(3)} AND timestamp < {to:DateTime64(3)}
        ${pf}
      GROUP BY category
      ORDER BY count DESC
    `,
    params: {
      projectId: ctx.projectId,
      tool,
      from: ctx.from,
      to: ctx.to,
      ...platformParams(ctx.platform),
    },
  });

  const total = rows.reduce((sum, r) => sum + Number(r.count), 0);
  return rows.map((r) => ({
    category: r.category,
    count: Number(r.count),
    percentage: total > 0 ? Number(r.count) / total : 0,
  }));
}

export async function queryToolPlatformBreakdown(
  ctx: QueryContext,
  tool: string,
): Promise<PlatformBreakdown[]> {
  const rows = await queryAnalytics<{ platform: string; count: number }>({
    workspaceId: ctx.workspaceId,
    projectId: ctx.projectId,
    query: `
      SELECT
        coalesce(platform, 'unknown') AS platform,
        count() AS count
      FROM events
      WHERE project_id = {projectId:String}
        AND event_type = 'tool_call'
        AND event_name = {tool:String}
        AND timestamp >= {from:DateTime64(3)} AND timestamp < {to:DateTime64(3)}
      GROUP BY platform
      ORDER BY count DESC
    `,
    params: {
      projectId: ctx.projectId,
      tool,
      from: ctx.from,
      to: ctx.to,
    },
  });

  const total = rows.reduce((sum, r) => sum + Number(r.count), 0);
  return rows.map((r) => ({
    platform: r.platform,
    count: Number(r.count),
    percentage: total > 0 ? Number(r.count) / total : 0,
  }));
}

export async function queryToolRecentInvocations(
  ctx: QueryContext,
  tool: string,
  page: number,
  pageSize: number,
  countries?: string[],
): Promise<{ invocations: ToolInvocation[]; total: number }> {
  const pf = platformFilter(ctx.platform);
  const country = countryFilter(countries);
  const cf = country ? `AND ${country.condition}` : "";
  const offset = (page - 1) * pageSize;

  const rows = await queryAnalytics<Omit<ToolInvocation, "customEvents">>({
    workspaceId: ctx.workspaceId,
    projectId: ctx.projectId,
    query: `
      SELECT
        event_id AS eventId,
        timestamp,
        trace_id AS traceId,
        session_id AS sessionId,
        user_id AS userId,
        coalesce(status, 'unknown') AS status,
        latency_ms AS latencyMs,
        coalesce(platform, 'unknown') AS platform,
        error_category AS errorCategory,
        error_message AS errorMessage,
        country_code AS countryCode,
        is_retry AS isRetry,
        input_values AS inputValues,
        output_content AS outputContent,
        metadata
      FROM events
      WHERE project_id = {projectId:String}
        AND event_type = 'tool_call'
        AND event_name = {tool:String}
        AND timestamp >= {from:DateTime64(3)} AND timestamp < {to:DateTime64(3)}
        ${pf}
        ${cf}
      -- Same as the invocation feed: event_id breaks timestamp ties so paging
      -- is deterministic, and an event stored twice is one call.
      ORDER BY timestamp DESC, event_id DESC
      LIMIT 1 BY event_id
      LIMIT {limit:UInt32} OFFSET {offset:UInt32}
    `,
    params: {
      projectId: ctx.projectId,
      tool,
      from: ctx.from,
      to: ctx.to,
      limit: pageSize,
      offset,
      ...platformParams(ctx.platform),
      ...country?.params,
    },
  });

  // Both lookups depend only on the page. A row without its own user_id
  // takes the first user identified in its session (#145): another instance
  // of a stateless fleet, or the same one before identify(), stamps none.
  const [customEventsByTrace, sessionUsers] = await Promise.all([
    queryCustomEventsByTrace(
      ctx,
      rows.map((r) => r.traceId),
    ),
    querySessionUsers(
      ctx,
      rows.filter((r) => !r.userId).map((r) => r.sessionId),
    ),
  ]);
  const invocations: ToolInvocation[] = rows.map((r) => ({
    ...r,
    userId: r.userId || (sessionUsers.get(r.sessionId) ?? r.userId),
    customEvents: customEventsByTrace.get(r.traceId) ?? [],
  }));

  const countRows = await queryAnalytics<{ total: number | string }>({
    workspaceId: ctx.workspaceId,
    projectId: ctx.projectId,
    query: `
      SELECT count(DISTINCT event_id) AS total
      FROM events
      WHERE project_id = {projectId:String}
        AND event_type = 'tool_call'
        AND event_name = {tool:String}
        AND timestamp >= {from:DateTime64(3)} AND timestamp < {to:DateTime64(3)}
        ${pf}
        ${cf}
    `,
    params: {
      projectId: ctx.projectId,
      tool,
      from: ctx.from,
      to: ctx.to,
      ...platformParams(ctx.platform),
      ...country?.params,
    },
  });

  return { invocations, total: Number(countRows[0]?.total ?? 0) };
}

/**
 * Custom `yavio.track()` events that ran inside the listed traces, keyed by
 * trace id. Integrators with input/output capture disabled report their
 * curated fields this way (same trace, separate event), so the invocation
 * detail joins them back in. Reuses the invocation time window: a track event
 * is emitted during its tool call, so it shares the call's timestamp to
 * within the handler's runtime.
 */
async function queryCustomEventsByTrace(
  ctx: QueryContext,
  traceIds: string[],
): Promise<Map<string, CustomEventEntry[]>> {
  const byTrace = new Map<string, CustomEventEntry[]>();
  const ids = [...new Set(traceIds.filter((id) => id !== ""))];
  if (ids.length === 0) return byTrace;

  const rows = await queryAnalytics<CustomEventEntry & { traceId: string }>({
    workspaceId: ctx.workspaceId,
    projectId: ctx.projectId,
    query: `
      SELECT
        trace_id AS traceId,
        event_name AS eventName,
        metadata,
        timestamp
      FROM events
      WHERE project_id = {projectId:String}
        AND event_type = 'track'
        AND trace_id IN ({traceIds:Array(String)})
        AND metadata != '{}'
        AND timestamp >= {from:DateTime64(3)} AND timestamp < {to:DateTime64(3)}
      ORDER BY timestamp
    `,
    params: {
      projectId: ctx.projectId,
      traceIds: ids,
      from: ctx.from,
      to: ctx.to,
    },
  });

  for (const { traceId, ...entry } of rows) {
    const list = byTrace.get(traceId);
    if (list) list.push(entry);
    else byTrace.set(traceId, [entry]);
  }
  return byTrace;
}

export async function queryToolRecentIntents(
  ctx: QueryContext,
  tool: string,
): Promise<RecentIntent[]> {
  const pf = platformFilter(ctx.platform);

  return queryAnalytics<RecentIntent>({
    workspaceId: ctx.workspaceId,
    projectId: ctx.projectId,
    query: `
      SELECT
        event_id AS eventId,
        timestamp,
        JSONExtractString(intent_signals, 'intent') AS intent,
        JSONExtractString(intent_signals, 'source') AS source,
        session_id AS sessionId,
        coalesce(status, 'unknown') AS status
      FROM events
      WHERE project_id = {projectId:String}
        AND event_type = 'tool_call'
        AND event_name = {tool:String}
        AND ${HAS_INTENT_SQL}
        AND timestamp >= {from:DateTime64(3)} AND timestamp < {to:DateTime64(3)}
        ${pf}
      ORDER BY timestamp DESC, event_id DESC
      LIMIT 1 BY event_id
      LIMIT 20
    `,
    params: {
      projectId: ctx.projectId,
      tool,
      from: ctx.from,
      to: ctx.to,
      ...platformParams(ctx.platform),
    },
  });
}

/**
 * Read the intent-capture state the SDK reports on connection events.
 * Aggregated over the last 7 days so a mixed fleet (rolling deploy, staging
 * and production sharing a project) doesn't flap the status with every
 * connection — any recent instance reporting enabled wins. Falls back to the
 * latest connection ever when the window is empty. Deliberately unfiltered
 * by the dashboard date range: the status reflects current SDK
 * configuration, not the selected period.
 */
export async function queryIntentStatus(ctx: QueryContext): Promise<IntentStatus> {
  interface StatusRow {
    cnt: number;
    hasFlag: number;
    enabled: number;
    sdkVersion: string | null;
  }

  const toStatus = (row: StatusRow | undefined): IntentStatus | null => {
    if (!row || !Number(row.cnt)) return null;
    if (!Number(row.hasFlag)) return { status: "unsupported", sdkVersion: row.sdkVersion };
    return {
      status: Number(row.enabled) ? "enabled" : "disabled",
      sdkVersion: row.sdkVersion,
    };
  };

  const recent = await queryAnalytics<StatusRow>({
    workspaceId: ctx.workspaceId,
    projectId: ctx.projectId,
    query: `
      SELECT
        count() AS cnt,
        max(JSONHas(metadata, 'intent_enabled')) AS hasFlag,
        max(JSONExtractBool(metadata, 'intent_enabled')) AS enabled,
        argMax(sdk_version, timestamp) AS sdkVersion
      FROM events
      WHERE project_id = {projectId:String}
        AND event_type = 'connection'
        AND timestamp >= now() - INTERVAL 7 DAY
    `,
    params: { projectId: ctx.projectId },
  });

  const recentStatus = toStatus(recent[0]);
  if (recentStatus) return recentStatus;

  const latest = await queryAnalytics<StatusRow>({
    workspaceId: ctx.workspaceId,
    projectId: ctx.projectId,
    query: `
      SELECT
        1 AS cnt,
        JSONHas(metadata, 'intent_enabled') AS hasFlag,
        JSONExtractBool(metadata, 'intent_enabled') AS enabled,
        sdk_version AS sdkVersion
      FROM events
      WHERE project_id = {projectId:String}
        AND event_type = 'connection'
      ORDER BY timestamp DESC
      LIMIT 1
    `,
    params: { projectId: ctx.projectId },
  });

  return toStatus(latest[0]) ?? { status: "unknown", sdkVersion: null };
}

export async function queryToolRegistryEntry(
  ctx: QueryContext,
  tool: string,
): Promise<ToolRegistryEntry | null> {
  const rows = await queryAnalytics<ToolRegistryEntry>({
    workspaceId: ctx.workspaceId,
    projectId: ctx.projectId,
    query: `
      SELECT
        tool_name AS toolName,
        description,
        input_schema AS inputSchema,
        registered_at AS registeredAt,
        updated_at AS updatedAt
      FROM tool_registry FINAL
      WHERE project_id = {projectId:String}
        AND tool_name = {tool:String}
    `,
    params: {
      projectId: ctx.projectId,
      tool,
    },
  });

  return rows[0] ?? null;
}
