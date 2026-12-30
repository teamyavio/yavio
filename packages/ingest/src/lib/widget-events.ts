import type { BaseEvent, EventType } from "@yavio/shared/events";
import type { AuthContext } from "../types.js";

/**
 * The event types a widget token can send: what the React SDK captures by
 * itself, and the four calls its hook offers. Everything else describes the
 * server and needs its API key.
 */
export const WIDGET_TOKEN_EVENT_TYPES: ReadonlySet<EventType> = new Set<EventType>([
  "step",
  "track",
  "conversion",
  "identify",
  "widget_render",
  "widget_error",
  "widget_visibility",
  "widget_click",
  "widget_scroll",
  "widget_form_field",
  "widget_form_submit",
  "widget_link_click",
  "widget_navigation",
  "widget_focus",
  "widget_performance",
  "widget_rage_click",
]);

/** Why an event cannot be sent with a widget token; undefined when it can. */
export function refuseForWidgetToken(event: BaseEvent): string | undefined {
  if (WIDGET_TOKEN_EVENT_TYPES.has(event.event_type)) return undefined;
  return `event_type: ${event.event_type} cannot be sent with a widget token`;
}

/**
 * A widget token's events as they are stored: `source` is "widget" and
 * `session_id` the token's session, whatever the request says. The React SDK
 * sends exactly these values.
 */
export function asWidgetEvents(events: BaseEvent[], ctx: AuthContext): BaseEvent[] {
  return events.map((event) => ({
    ...event,
    source: "widget" as const,
    session_id: ctx.sessionId ?? event.session_id,
  }));
}
