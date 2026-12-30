/**
 * Client-side best-effort PII stripping.
 *
 * Recursively walks all string values and replaces patterns matching
 * common PII (emails, IBANs, credit cards, SSNs, phone numbers) and
 * credentials (by field name and by shape). The
 * string-level rules live in @yavio/shared/pii (#182), shared with the
 * ingestion API's authoritative stripper and bundled into this package, so
 * the published SDK gains no dependency. Not configurable. Defense-in-depth
 * layer (the ingestion API strips again).
 */

import { redactSecretField, stripPiiString } from "@yavio/shared/pii";

/**
 * How much repeated content one walk keeps, in characters (keys and strings;
 * every value counts one more). An object graph with many shared references
 * grows exponentially once it is written out as JSON; past this budget a
 * repeat becomes `"[Repeated]"`, so an event stays at most this much larger
 * than its distinct content.
 */
const MAX_REPEATED_CHARS = 100_000;

/**
 * Recursively strip PII from all string values. Returns a new object. A true
 * cycle becomes `"[Circular]"`; an object that is only referenced more than
 * once is stripped once and kept at every place it occurs (#194).
 */
export function stripPii<T>(data: T): T {
  /** The objects between the root and the current value. */
  const path = new Set<object>();
  /** Every object already walked, with its size written out. */
  const walked = new Map<object, { result: unknown; chars: number }>();
  let chars = 0;
  let repeatedChars = 0;

  function walk(value: unknown): unknown {
    chars += 1;
    if (typeof value === "string") {
      chars += value.length;
      // The SDK's rules: dashed SSNs only, no ITIN or address pattern. A
      // string that is exactly a valid traceparent comes back unchanged.
      return stripPiiString(value, "sdk").result;
    }
    if (value !== null && typeof value === "object") {
      if (path.has(value)) return "[Circular]";
      const known = walked.get(value);
      if (known) {
        if (repeatedChars + known.chars > MAX_REPEATED_CHARS) return "[Repeated]";
        repeatedChars += known.chars;
        chars += known.chars;
        return known.result;
      }

      const before = chars;
      path.add(value);
      const result = Array.isArray(value) ? value.map((item) => walk(item)) : walkObject(value);
      path.delete(value);
      walked.set(value, { result, chars: chars - before });
      return result;
    }
    return value;
  }

  function walkObject(value: object): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) {
      chars += key.length;
      result[key] = walk(redactSecretField(key, val).value);
    }
    return result;
  }

  return walk(data) as T;
}
