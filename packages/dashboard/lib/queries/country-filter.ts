import { UNKNOWN_COUNTRY } from "@/lib/analytics/validation";
import { queryAnalytics } from "@/lib/clickhouse/analytics-client";

interface QueryContext {
  workspaceId: string;
  projectId: string;
  from: string;
  to: string;
  platform?: string[];
}

/**
 * Condition and parameters of the country filter (#47), or null without a
 * selection. A call without a country is stored as NULL and matched here as
 * '', the way the Locations card groups it.
 */
export function countryFilter(
  countries: string[] | undefined,
): { condition: string; params: { countries: string[] } } | null {
  if (!countries || countries.length === 0) return null;
  return {
    condition: "ifNull(country_code, '') IN ({countries:Array(String)})",
    params: { countries: countries.map((c) => (c === UNKNOWN_COUNTRY ? "" : c)) },
  };
}

/**
 * The countries the filter offers: those of the tool calls in the range
 * (of one tool, when given), most calls first, UNKNOWN_COUNTRY last. The
 * list's other filters do not narrow it, so an option never disappears
 * while the user combines them.
 */
export async function queryInvocationCountries(
  ctx: QueryContext,
  tool?: string,
): Promise<string[]> {
  const conditions = [
    "project_id = {projectId:String}",
    "event_type = 'tool_call'",
    "timestamp >= {from:DateTime64(3)} AND timestamp < {to:DateTime64(3)}",
  ];
  const params: Record<string, unknown> = {
    projectId: ctx.projectId,
    from: ctx.from,
    to: ctx.to,
  };
  if (ctx.platform && ctx.platform.length > 0) {
    conditions.push("platform IN ({platforms:Array(String)})");
    params.platforms = ctx.platform;
  }
  if (tool) {
    conditions.push("event_name = {tool:String}");
    params.tool = tool;
  }

  const rows = await queryAnalytics<{ country: string }>({
    workspaceId: ctx.workspaceId,
    projectId: ctx.projectId,
    query: `
      SELECT ifNull(country_code, '') AS country
      FROM events
      WHERE ${conditions.join("\n        AND ")}
      GROUP BY country
      ORDER BY country = '', count() DESC, country
    `,
    params,
  });
  return rows.map((r) => r.country || UNKNOWN_COUNTRY);
}
