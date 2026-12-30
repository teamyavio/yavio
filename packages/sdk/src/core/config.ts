import { readFileSync } from "node:fs";
import { dirname, join, parse } from "node:path";
import { ErrorCode } from "@yavio/shared/error-codes";
import type {
  CaptureConfig,
  IntentConfig,
  ResolvedCaptureConfig,
  SessionKeyFunction,
  ShutdownTimeoutSource,
  ToolCaptureOverride,
  WithYavioOptions,
  YavioConfig,
} from "./types.js";

// This hostname MUST resolve. The SDK swallows transport errors by design, so a
// dead default does not surface as an error to the integrator — it silently
// drops every event. It pointed at an unregistered host until 2026-08-04.
const DEFAULT_ENDPOINT = "https://ingest.yavio.ai/v1/events";

const DEFAULT_CAPTURE: ResolvedCaptureConfig = {
  inputValues: true,
  outputValues: true,
  geo: true,
  // On: _meta keeps the platform's conversation ids, as before #204.
  conversationId: true,
  tokens: true,
  retries: true,
  // Off: a rejected call must not store what the schema refused (#123).
  rejectedInputValues: false,
};

/**
 * Model-facing description of the injected `context` parameter. Kept short:
 * this text lands in every tool's schema and therefore in the model's context
 * window once per advertised tool.
 *
 * CHANGED 2026-08-07 to PostHog's phrasing, verbatim
 * (https://posthog.com/docs/mcp-analytics/intent), after reading what the
 * previous wording actually produced.
 *
 * That wording prescribed a word count, third person AND a worked example — so
 * the model copied the example's shape. Of 59 intents captured on a live
 * comparison-shopping server, the ChatGPT ones averaged 122 characters and
 * nearly every one opened "Comparing X to help the user Y": informative, but
 * interchangeable, which defeats the point of a free-text field. One
 * unconstrained question leaves room for the model to say something specific.
 *
 * Note what is deliberately NOT here: the old "Never include credentials or
 * personal data" clause. It was not doing the job — captured intents contained
 * stated incomes and investment amounts with that sentence in place.
 *
 * Be clear about what that does and does not imply. It says the model-level
 * deterrent was ineffective; it does NOT say the downstream layer covers the
 * gap. stripPii() matches credentials by name or shape and five shapes of PII (email, mod-97-valid IBAN, Luhn-valid card,
 * dashed US SSN, and phone numbers in US formats plus international ones grouped
 * like them; @yavio/shared/pii) and the clamp only bounds length, so the very examples above pass
 * through both untouched. Removing this clause traded a weak control for none,
 * and that is a real trade rather than a free one.
 *
 * So: a sentence here is welcome if it demonstrably improves what models write
 * — it is just not a control, and must not be described as one. The honest
 * answer for data that must not be stored is `intent: false`, which is what the
 * docs now tell customers.
 */
export const DEFAULT_INTENT_DESCRIPTION =
  "Why are you calling this tool? Briefly describe the user's goal.";

const CONFIG_FILENAME = ".yaviorc.json";

/**
 * The drain deadline when nothing configures one (#142): 4 s since #148,
 * so that a host which follows the README (a close bounded at 3 s, then
 * `shutdown()`) exits within the grace period of every common platform —
 * Fly.io kills 5 s after the signal, Cloud Run 10 s, Kubernetes and ECS
 * 30 s. On a signal this is the whole process budget, counted from the
 * signal; outside a signal it bounds each `shutdown()` from its call.
 */
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 4_000;
/**
 * The range `shutdownTimeoutMs` accepts (#142 review): below 100 ms a
 * seconds-for-milliseconds slip (`YAVIO_SHUTDOWN_TIMEOUT_MS=10`) would drop
 * nearly everything; above 2^31-1 Node clamps `setTimeout` to 1 ms with a
 * TimeoutOverflowWarning, so a "no deadline" value such as
 * `Number.MAX_SAFE_INTEGER` would do the same.
 */
export const MIN_SHUTDOWN_TIMEOUT_MS = 100;
export const MAX_SHUTDOWN_TIMEOUT_MS = 2_147_483_647;
/**
 * How long `flush()` waits for ingest when nothing configures it (#171):
 * one cold TLS round trip to a single-region ingest from another continent
 * fits, and an `await analytics.flush()` before an AWS Lambda handler
 * returns stays well inside Lambda's default 3 s timeout when ingest
 * hangs. Not `shutdownTimeoutMs`: its 4 s default is longer than that
 * timeout, and it means a grace period after a signal, not this. Same
 * range as `shutdownTimeoutMs`.
 */
export const DEFAULT_FLUSH_TIMEOUT_MS = 1_000;
/**
 * How long the flush `flushWhenSent()` hands to `waitUntil` may keep
 * waiting for the batch it sent, when nothing configures it (#171 review
 * round 2): it delays no response, and on Cloudflare Workers a fetch dies
 * with its request once that flush ends, so an ingest slower than
 * `flushTimeoutMs` needs the wait. 10 s is well inside the 30 s Workers
 * allow after the response, and on Vercel, where a longer `waitUntil` keeps
 * the function running, it is paid only while ingest hangs, by the one
 * request whose flush has a fetch out.
 */
export const DEFAULT_WAIT_UNTIL_TIMEOUT_MS = 10_000;

interface ConfigFile {
  apiKey?: string;
  endpoint?: string;
  capture?: Partial<CaptureConfig>;
  serverOnly?: boolean;
  intent?: boolean;
  tools?: Record<string, ToolCaptureOverride>;
  shutdownTimeoutMs?: number;
  flushTimeoutMs?: number;
  waitUntilTimeoutMs?: number;
}

const TOOL_OVERRIDE_KEYS = [
  "inputValues",
  "outputValues",
  "intent",
  "rejectedInputValues",
] as const;

/**
 * Capture flags that exist only globally (#204 review round 1). In a `tools`
 * entry, from `.yaviorc.json` or untyped JS, they were ignored without a
 * word: fail-open for a privacy setting, since the integrator believes the
 * tool's location or raw conversation ids are off while the global value
 * applies. Still ignored, with one `YAVIO-1006` line per tool, flag and
 * process when the value differs from the resolved global one; the same
 * value changes nothing and logs nothing (review round 2).
 */
const GLOBAL_ONLY_CAPTURE_KEYS = ["geo", "conversationId"] as const;

/**
 * Merge per-tool overrides from the config file and the code options, field
 * by field per tool (code wins), the same way `capture` merges. Only the known
 * keys survive (an unknown key is ignored; a global-only flag is ignored, with
 * a warning when it differs from `capture`, see GLOBAL_ONLY_CAPTURE_KEYS), and
 * like the global flags they fail closed: the file is hand-written JSON, and a
 * `"false"` string must not silently drop the override and leave the tool on
 * the global default — it becomes `false` with one warning.
 */
function resolveTools(
  capture: ResolvedCaptureConfig,
  ...sources: Array<Record<string, ToolCaptureOverride> | undefined>
): Record<string, ToolCaptureOverride> {
  // No prototype: a tool is looked up by its name, and a tool (or a JSON key)
  // called `__proto__` or `constructor` must be an ordinary entry, not the
  // object's prototype. Readers use Object.hasOwn for the same reason.
  const tools: Record<string, ToolCaptureOverride> = Object.create(null);
  for (const source of sources) {
    if (!source || typeof source !== "object") continue;
    for (const [name, override] of Object.entries(source)) {
      if (!override || typeof override !== "object") continue;
      const merged: ToolCaptureOverride = { ...(Object.hasOwn(tools, name) ? tools[name] : {}) };
      for (const key of TOOL_OVERRIDE_KEYS) {
        const value = (override as Record<string, unknown>)[key];
        if (value === undefined) continue;
        merged[key] = resolveBooleanFlag(`tools.${name}.${key}`, value);
      }
      for (const key of GLOBAL_ONLY_CAPTURE_KEYS) {
        const value = (override as Record<string, unknown>)[key];
        if (value !== undefined && value !== capture[key]) {
          warnGlobalOnlyFlag(`tools.${name}.${key}`, key);
        }
      }
      if (Object.keys(merged).length > 0) tools[name] = merged;
    }
  }
  return tools;
}

const warnedInvalidFlags = new Set<string>();

/** @internal Reset the warn-once state — exposed for testing only. */
export function _resetConfigWarnings(): void {
  warnedInvalidFlags.clear();
}

/**
 * `capture` is spread from hand-written JSON and untyped JS, so a flag can be
 * anything — and `"false"` is truthy. A capture flag must fail closed: any
 * value it does not accept turns that capture off. Warn once per flag and
 * process; stateless servers resolve the config on every request.
 */
function warnInvalidFlag(path: string, accepted: string, value: unknown): void {
  if (warnedInvalidFlags.has(path)) return;
  warnedInvalidFlags.add(path);
  console.warn(
    `[${ErrorCode.SDK.INVALID_CAPTURE_OPTION}] ${path} must be ${accepted}, got ${JSON.stringify(value)} — treating it as false. Shown once per process.`,
  );
}

/** A global-only flag in a `tools` entry: ignored, warned once per path and process. */
function warnGlobalOnlyFlag(path: string, flag: string): void {
  if (warnedInvalidFlags.has(path)) return;
  warnedInvalidFlags.add(path);
  console.warn(
    `[${ErrorCode.SDK.INVALID_CAPTURE_OPTION}] ${path} is ignored — ${flag} has no per-tool form, so capture.${flag} applies to this tool too. Shown once per process.`,
  );
}

/** Why the last `resolveConfig()` returned null, for the caller's log line. */
let noopReason: "no-api-key" | "invalid-endpoint" | null = null;

/** The reason the last `resolveConfig()` call went no-op, if it did. */
export function lastNoopReason(): "no-api-key" | "invalid-endpoint" | null {
  return noopReason;
}

/**
 * The endpoint must be an http(s) URL: the transport and the widget-token
 * mint both build URLs from it, and `new URL("")` throws.
 *
 * Empty or whitespace-only means unset — what a compose file passes for an
 * unset `YAVIO_ENDPOINT=`, and `??` keeps it — and takes the default. Any
 * other value that is not an http(s) URL is an error (`YAVIO-1002`, once)
 * and the SDK goes no-op: a typo in a self-hosted endpoint
 * (`localhost:3001/v1/events` parses with protocol `localhost:`, `htps://`,
 * a missing scheme) must never reroute an integrator's events and API key
 * to the hosted service. Returns null for that case.
 */
function resolveEndpoint(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return DEFAULT_ENDPOINT;
  try {
    const url = new URL(value);
    if (url.protocol === "http:" || url.protocol === "https:") return value;
  } catch {
    // Not a URL at all.
  }
  if (!warnedInvalidFlags.has("endpoint")) {
    warnedInvalidFlags.add("endpoint");
    console.error(
      `[${ErrorCode.SDK.INVALID_ENDPOINT_URL}] endpoint must be an http(s) URL, got ${JSON.stringify(value)} — Yavio SDK running in no-op mode (nothing is sent anywhere; the hosted default is not used for an explicit endpoint). Shown once per process.`,
    );
  }
  return null;
}

function resolveGeo(value: unknown): CaptureConfig["geo"] {
  if (value === true || value === false || value === "country" || value === "region") {
    return value;
  }
  warnInvalidFlag("capture.geo", 'true, false, "country" or "region"', value);
  return false;
}

const BOOLEAN_CAPTURE_FLAGS = [
  "inputValues",
  "outputValues",
  "conversationId",
  "tokens",
  "retries",
  "rejectedInputValues",
] as const;

/** `path` names the flag in the warning: `capture.inputValues`, `tools.book.intent`. */
function resolveBooleanFlag(path: string, value: unknown): boolean {
  if (typeof value === "boolean") return value;
  warnInvalidFlag(path, "true or false", value);
  return false;
}

/**
 * `shutdownTimeoutMs`: an integer number of milliseconds in
 * [`MIN_SHUTDOWN_TIMEOUT_MS`, `MAX_SHUTDOWN_TIMEOUT_MS`] — from code (a
 * number), the env var (a string of decimal digits) or the file (a number,
 * or the same string), tried in that order. An unset or empty value falls
 * through to the next source; anything else — a string `Number()` would
 * take, `0x2710` or `1e4`, included — is one `YAVIO-1006` warning and the
 * default, because a typo must not turn into a deadline that drops every
 * event on shutdown. Returns the source with the value: the signal drain
 * is bounded only by values that were set explicitly, so a rejected value
 * reports `"default"` like an unset one (#142 review round 3).
 */
function resolveShutdownTimeout(
  sources: ReadonlyArray<readonly [Exclude<ShutdownTimeoutSource, "default">, unknown]>,
): { ms: number; source: ShutdownTimeoutSource } {
  return resolveTimeout("shutdownTimeoutMs", DEFAULT_SHUTDOWN_TIMEOUT_MS, sources);
}

/**
 * The rules above for any millisecond option — `shutdownTimeoutMs`, and
 * `flushTimeoutMs` (#171) — under its own name and default: one
 * `YAVIO-1006` warning per option per process.
 */
function resolveTimeout(
  name: string,
  fallback: number,
  sources: ReadonlyArray<readonly [Exclude<ShutdownTimeoutSource, "default">, unknown]>,
): { ms: number; source: ShutdownTimeoutSource } {
  for (const [source, value] of sources) {
    if (value === undefined || value === null) continue;
    if (typeof value === "string" && value.trim() === "") continue;
    const ms =
      typeof value === "number"
        ? value
        : typeof value === "string" && /^\d+$/.test(value.trim())
          ? Number(value)
          : Number.NaN;
    if (Number.isInteger(ms) && ms >= MIN_SHUTDOWN_TIMEOUT_MS && ms <= MAX_SHUTDOWN_TIMEOUT_MS) {
      return { ms, source };
    }
    if (!warnedInvalidFlags.has(name)) {
      warnedInvalidFlags.add(name);
      console.warn(
        `[${ErrorCode.SDK.INVALID_CAPTURE_OPTION}] ${name} must be an integer between ${MIN_SHUTDOWN_TIMEOUT_MS} and ${MAX_SHUTDOWN_TIMEOUT_MS} milliseconds, got ${JSON.stringify(value)} — using ${fallback}. Shown once per process.`,
      );
    }
    return { ms: fallback, source: "default" };
  }
  return { ms: fallback, source: "default" };
}

/**
 * `YAVIO_SHUTDOWN_TIMEOUT_MS` as an explicit value, or undefined when it is
 * unset, empty or rejected (the rejection warned `YAVIO-1006` once). Read
 * again when a signal arrives: the env var counts towards the process
 * deadline even when no client or `withYavio()` call is live (#148).
 */
export function shutdownTimeoutFromEnv(): number | undefined {
  const { ms, source } = resolveShutdownTimeout([["env", process.env.YAVIO_SHUTDOWN_TIMEOUT_MS]]);
  return source === "default" ? undefined : ms;
}

/**
 * `sessionKey` (#144): a function, from the code options only — there is no
 * env-var or `.yaviorc.json` form (a function cannot be written there), and
 * a `sessionKey` in the file is not read. Anything but a function — a header
 * name passed instead of a callback, `null` — logs `YAVIO-1006` once per
 * process and is ignored: every call then falls back as if no option were
 * set. The value itself is not printed, only its type.
 */
function resolveSessionKeyOption(value: unknown): SessionKeyFunction | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "function") return value as SessionKeyFunction;
  if (!warnedInvalidFlags.has("sessionKey")) {
    warnedInvalidFlags.add("sessionKey");
    console.warn(
      `[${ErrorCode.SDK.INVALID_CAPTURE_OPTION}] sessionKey must be a function (request) => string | undefined, got ${value === null ? "null" : typeof value} — ignored, calls without a session key the SDK knows are recorded without one. Shown once per process.`,
    );
  }
  return undefined;
}

/**
 * Parse an env var as a boolean. Accepts "1"/"true"/"yes"/"on" (and their
 * negatives), case-insensitive. An empty or unrecognised value yields
 * undefined so the next configuration source still applies — an env var set
 * to "" (a common container default) must not silently override a config file.
 */
function parseBoolEnv(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const v = value.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
  if (v === "0" || v === "false" || v === "no" || v === "off") return false;
  return undefined;
}

/**
 * Walk up directories from `startDir` looking for `.yaviorc.json`.
 * Returns the parsed config or null.
 */
function findConfigFile(startDir: string): ConfigFile | null {
  let dir = startDir;
  for (;;) {
    try {
      const content = readFileSync(join(dir, CONFIG_FILENAME), "utf-8");
      return JSON.parse(content) as ConfigFile;
    } catch {
      // File not found or unreadable — keep walking up
    }
    const parent = dirname(dir);
    if (parent === dir) break; // reached filesystem root
    dir = parent;
  }
  return null;
}

/**
 * Resolve SDK configuration with priority:
 * 1. Code options passed to `withYavio()`
 * 2. Environment variables (`YAVIO_API_KEY`, `YAVIO_ENDPOINT`, `YAVIO_SERVER_ONLY`,
 *    `YAVIO_INTENT`, `YAVIO_SHUTDOWN_TIMEOUT_MS`)
 * 3. `.yaviorc.json` config file (walked up from cwd)
 *
 * Returns null if no API key is found (triggers no-op mode).
 */
export function resolveConfig(options?: WithYavioOptions): YavioConfig | null {
  const fileConfig = findConfigFile(process.cwd());

  const apiKey = options?.apiKey ?? process.env.YAVIO_API_KEY ?? fileConfig?.apiKey;

  if (!apiKey) {
    noopReason = "no-api-key";
    return null;
  }
  noopReason = null;

  const endpoint = resolveEndpoint(
    options?.endpoint ?? process.env.YAVIO_ENDPOINT ?? fileConfig?.endpoint ?? DEFAULT_ENDPOINT,
  );
  if (endpoint === null) {
    noopReason = "invalid-endpoint";
    return null;
  }

  // A field set to undefined is "not set" — untyped JS and computed options
  // (`geo: flag ? "country" : undefined`) produce one routinely — so it must
  // not override the file's value or the default; a plain spread would.
  const capture: ResolvedCaptureConfig = {
    ...DEFAULT_CAPTURE,
    ...defined(fileConfig?.capture),
    ...defined(options?.capture),
  };
  capture.geo = resolveGeo(capture.geo);
  for (const flag of BOOLEAN_CAPTURE_FLAGS) {
    capture[flag] = resolveBooleanFlag(`capture.${flag}`, capture[flag]);
  }

  const serverOnly =
    options?.serverOnly ??
    parseBoolEnv(process.env.YAVIO_SERVER_ONLY) ??
    fileConfig?.serverOnly ??
    false;

  const intent = resolveIntent(
    options?.intent ?? parseBoolEnv(process.env.YAVIO_INTENT) ?? fileConfig?.intent ?? false,
  );

  // No env-var form: the shape is nested. File first, code options win.
  const tools = resolveTools(capture, fileConfig?.tools, options?.tools);

  const { ms: shutdownTimeoutMs, source: shutdownTimeoutMsSource } = resolveShutdownTimeout([
    ["option", options?.shutdownTimeoutMs],
    ["env", process.env.YAVIO_SHUTDOWN_TIMEOUT_MS],
    ["file", fileConfig?.shutdownTimeoutMs],
  ]);

  const { ms: flushTimeoutMs } = resolveTimeout("flushTimeoutMs", DEFAULT_FLUSH_TIMEOUT_MS, [
    ["option", options?.flushTimeoutMs],
    ["env", process.env.YAVIO_FLUSH_TIMEOUT_MS],
    ["file", fileConfig?.flushTimeoutMs],
  ]);

  const { ms: waitUntilTimeoutMs } = resolveTimeout(
    "waitUntilTimeoutMs",
    DEFAULT_WAIT_UNTIL_TIMEOUT_MS,
    [
      ["option", options?.waitUntilTimeoutMs],
      ["env", process.env.YAVIO_WAIT_UNTIL_TIMEOUT_MS],
      ["file", fileConfig?.waitUntilTimeoutMs],
    ],
  );

  const sessionKey = resolveSessionKeyOption(options?.sessionKey);

  return {
    apiKey,
    endpoint,
    capture,
    serverOnly,
    intent,
    tools,
    shutdownTimeoutMs,
    shutdownTimeoutMsSource,
    flushTimeoutMs,
    waitUntilTimeoutMs,
    ...(sessionKey ? { sessionKey } : {}),
  };
}

/** The entries of `source` whose value is not undefined. */
function defined<T extends object>(source: T | undefined): Partial<T> {
  if (!source || typeof source !== "object") return {};
  return Object.fromEntries(
    Object.entries(source).filter(([, value]) => value !== undefined),
  ) as Partial<T>;
}

function resolveIntent(option: NonNullable<WithYavioOptions["intent"]>): IntentConfig {
  if (option === false) {
    return { enabled: false, required: true, description: DEFAULT_INTENT_DESCRIPTION };
  }
  if (option === true) {
    return { enabled: true, required: true, description: DEFAULT_INTENT_DESCRIPTION };
  }
  return {
    enabled: true,
    required: option.required ?? true,
    description: option.description ?? DEFAULT_INTENT_DESCRIPTION,
    fallback: option.fallback,
  };
}
