import { randomUUID } from "node:crypto";
import type { ClickHouseClient } from "@clickhouse/client";
import type { Database } from "@yavio/db/client";
import { EventType } from "@yavio/shared/events";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../index.js";
import type { ApiKeyResolver } from "../lib/api-key-resolver.js";
import type { BatchWriter } from "../lib/batch-writer.js";
import type { EnrichedEvent } from "../lib/event-enricher.js";
import { jwtSign } from "../lib/jwt.js";
import { WIDGET_TOKEN_EVENT_TYPES } from "../lib/widget-events.js";

// A widget token sends the events a widget has, stored as widget events of
// the token's own session. An API key sends every event type as it is.

const JWT_SECRET = "widget-events-secret";
const API_KEY = "yav_abc123def456abc123def456abc123de";
const PROJECT = "11111111-1111-1111-1111-111111111111";
const WORKSPACE = "22222222-2222-2222-2222-222222222222";
const SERVER_ONLY = [
  "tool_call",
  "connection",
  "resource_access",
  "prompt_usage",
  "sampling_call",
  "elicitation",
  "widget_response",
  "tool_discovery",
];

function event(type: string, extra: Record<string, unknown> = {}) {
  return {
    event_id: randomUUID(),
    event_type: type,
    trace_id: "trace-1",
    session_id: "ses-1",
    timestamp: new Date().toISOString(),
    source: "widget",
    ...(["step", "track", "conversion"].includes(type) ? { event_name: "checkout" } : {}),
    ...(type === "conversion" ? { conversion_value: 12.5, conversion_currency: "EUR" } : {}),
    ...(type === "identify" ? { user_id: "user-1" } : {}),
    ...(type === "tool_discovery" ? { tool_name: "search", description: "Searches" } : {}),
    ...extra,
  };
}

describe("events sent with a widget token", () => {
  let app: FastifyInstance;
  let stored: EnrichedEvent[];
  let registered: EnrichedEvent[];

  beforeEach(async () => {
    stored = [];
    registered = [];
    const writer = (into: EnrichedEvent[]) =>
      ({
        enqueue: vi.fn((events: EnrichedEvent[]) => {
          into.push(...events);
          return false;
        }),
      }) as unknown as BatchWriter;
    app = await createApp({
      db: { execute: async () => [{ "?column?": 1 }] } as unknown as Database,
      clickhouse: { ping: async () => ({ success: true }) } as unknown as ClickHouseClient,
      apiKeyResolver: {
        resolve: async (key: string) =>
          key === API_KEY ? { projectId: PROJECT, workspaceId: WORKSPACE } : null,
        clearCache: () => {},
      } as unknown as ApiKeyResolver,
      jwtSecret: JWT_SECRET,
      batchWriter: writer(stored),
      toolRegistryWriter: writer(registered),
      logger: false,
    });
  });

  afterEach(async () => {
    await app.close();
  });

  function widgetToken(): string {
    const now = Math.floor(Date.now() / 1000);
    return jwtSign(
      { pid: PROJECT, wid: WORKSPACE, tid: "trace-1", sid: "ses-1", iat: now, exp: now + 900 },
      JWT_SECRET,
    );
  }

  const send = (credential: string, events: unknown[]) =>
    app.inject({
      method: "POST",
      url: "/v1/events",
      headers: { authorization: `Bearer ${credential}` },
      payload: { events },
    });

  it("every event type is either a widget's or the server's", () => {
    // A new type has to be put on one of the two lists.
    expect([...WIDGET_TOKEN_EVENT_TYPES, ...SERVER_ONLY].sort()).toEqual(
      [...EventType.options].sort(),
    );
  });

  it.each([...WIDGET_TOKEN_EVENT_TYPES])("stores %s", async (type) => {
    const r = await send(widgetToken(), [event(type)]);
    expect(r.statusCode).toBe(200);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ event_type: type, source: "widget", session_id: "ses-1" });
  });

  it.each(SERVER_ONLY)("rejects %s", async (type) => {
    const r = await send(widgetToken(), [event(type)]);
    expect(r.statusCode).toBe(400);
    expect(r.json()).toMatchObject({
      accepted: 0,
      rejected: 1,
      errors: [{ index: 0, issues: [`event_type: ${type} cannot be sent with a widget token`] }],
    });
    expect([...stored, ...registered]).toEqual([]);
  });

  it("rejects only the events a widget token cannot send, under their index in the batch", async () => {
    const r = await send(widgetToken(), [
      event("widget_render"),
      { event_type: "not-an-event" },
      event("tool_discovery"),
      event("track"),
    ]);
    expect(r.statusCode).toBe(207);
    const body = r.json();
    expect(body).toMatchObject({ accepted: 2, rejected: 2 });
    expect(body.errors.map((e: { index: number }) => e.index)).toEqual([1, 2]);
    expect(stored.map((e) => e.event_type)).toEqual(["widget_render", "track"]);
    expect(registered).toEqual([]);
  });

  it("stores the token's session and the widget source, whatever the event says", async () => {
    const r = await send(widgetToken(), [
      event("track", { session_id: "another-session", source: "server" }),
    ]);
    expect(r.statusCode).toBe(200);
    expect(stored[0]).toMatchObject({ source: "widget", session_id: "ses-1" });
  });

  it("applies to a beacon with the token in its body too", async () => {
    const r = await app.inject({
      method: "POST",
      url: "/v1/events",
      headers: { "content-type": "text/plain;charset=UTF-8" },
      payload: JSON.stringify({
        token: widgetToken(),
        events: [event("tool_call"), event("widget_click", { session_id: "another-session" })],
      }),
    });
    expect(r.statusCode).toBe(207);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ event_type: "widget_click", session_id: "ses-1" });
  });

  it("leaves events sent with an API key as they are", async () => {
    const r = await send(API_KEY, [
      event("tool_call", { source: "server", session_id: "ses-2" }),
      event("tool_discovery", { source: "server" }),
      event("widget_render", { session_id: "ses-3" }),
    ]);
    expect(r.statusCode).toBe(200);
    expect(stored.map((e) => [e.event_type, e.source, e.session_id])).toEqual([
      ["tool_call", "server", "ses-2"],
      ["widget_render", "widget", "ses-3"],
    ]);
    expect(registered).toHaveLength(1);
  });
});
