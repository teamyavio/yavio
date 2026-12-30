/**
 * Credentials (passwords, API keys, access tokens) in captured data. Used by
 * the SDK's stripper and by ingest's through @yavio/shared/pii, with the same
 * rules in both. Three ways to recognise one:
 *
 * 1. By name: `redactSecretField()` for an object's field, `stripSecrets()`
 *    for `name=value`, `name: value` and `"name":"value"` inside a string (a
 *    URL, a header dump, JSON in a tool's text output, escaped or not).
 * 2. By shape, wherever it stands in a string: private key blocks, JWTs, the
 *    prefixes of common providers (SHAPES), `Bearer …` / `Basic …`, and the
 *    password in `scheme://user:password@host`.
 * 3. By place: an option on a command line (`--password …`) and an XML element
 *    (`<password>…</password>`), with the names of 1.
 *
 * Not recognised: a credential in prose without `:` or `=` ("my password is
 * …"), `-u user:password`, a value on the line after its name, a short value
 * named only `token` (it may be a currency: `"token": "USDC"`), an array of
 * credentials inside a JSON string, `{name: "password", value: "…"}` pairs,
 * PINs, and unnamed secrets of unknown shape.
 *
 * No lookbehind anywhere: see the module comment of pii.ts.
 */

export const SECRET_TOKEN = "[SECRET_REDACTED]";

/** Names whose value is a credential whatever it looks like (lower case, separators removed). */
const SECRET_NAME =
  /(?:password|passwort|kennwort|motdepasse|contrasen?a|wachtwoord|passwd|passphrase|passcode|pwd|secret|(?:api|access|account|auth|master|shared|subscription|private|signing|encryption|secret)key|connectionstring|credential|(?:access|auth|refresh|session|id|bearer|api|bot|secret|security|reset|csrf|xsrf)token)s?(?:hash|confirm|confirmation|repeat|value|pem|prod|production|staging|dev|test|live|\d{1,2})?$/;
/** Short names that only count as a whole word, for a value without spaces. */
const SECRET_WORD =
  /(?:^(?:pass|pw)|(?:^|[^a-z])(?:cvv2?|cvc2?|t?otp|jwt|(?:db|database|user|admin|root|login|smtp)[^a-z]?(?:pass|pw)|(?:security|verification|otp)[^a-z]?code))$/;
/** Of a payment also "approved": only a header's value is a credential. */
const AUTHORIZATION_VALUE =
  /^(?:(?:basic|bearer|digest|negotiate|token|apikey|aws4-hmac-sha256)\s|\S{16})/i;
/** `…token` that is a position in a list or a control signal, not a credential. */
const HARMLESS_TOKEN =
  /(?:page|next|prev|previous|continuation|cursor|sync|cancel|cancellation)token$/;
/** A bare `token` is only taken for a credential from this length on. */
const MIN_TOKEN_LENGTH = 16;
const MAX_NAME_LENGTH = 64;

/** Whether `value`, stored or written under `name`, is a credential. */
function isSecret(name: string, value: string): boolean {
  if (value === "" || value === SECRET_TOKEN) return false;
  const words = name
    .slice(-MAX_NAME_LENGTH)
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();
  const joined = words.replace(/[^a-z0-9]/g, "");
  if (SECRET_NAME.test(joined)) return true;
  if (joined.endsWith("authorization")) return AUTHORIZATION_VALUE.test(value);
  if (SECRET_WORD.test(words)) return !/\s/.test(value);
  if (joined.endsWith("token")) {
    return value.length >= MIN_TOKEN_LENGTH && !/\s/.test(value) && !HARMLESS_TOKEN.test(joined);
  }
  // "cookie" may also be a biscuit; a cookie header has a "=".
  return /cookies?$/.test(joined) && value.includes("=");
}

/** `api_keys: 5` counts them. */
function isCount(name: string, value: string): boolean {
  return /s$/i.test(name) && /^\d{1,4}$/.test(value);
}

/**
 * An object's field with a credential in it replaced: a string or number, or
 * those directly inside an array. Anything else comes back as it is, for the
 * caller's walk to descend into.
 */
export function redactSecretField(
  name: string,
  value: unknown,
): { value: unknown; redacted: boolean } {
  const secret = (v: unknown) =>
    (typeof v === "string" || typeof v === "number") && isSecret(name, String(v));
  if (secret(value) && !isCount(name, String(value)))
    return { value: SECRET_TOKEN, redacted: true };
  if (Array.isArray(value) && value.some(secret)) {
    return { value: value.map((v) => (secret(v) ? SECRET_TOKEN : v)), redacted: true };
  }
  return { value, redacted: false };
}

const PRIVATE_KEY =
  /-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g;

/** Tokens with a recognisable prefix, not directly after a letter or digit. */
const SHAPES = new RegExp(
  `(^|[^A-Za-z0-9])(${[
    // JWT (three parts) and JWE (five): see isShape()
    "eyJ[A-Za-z0-9_-]{10,}(?:\\.[A-Za-z0-9_-]*){0,4}",
    // Yavio
    "yav_[a-f0-9]{32,}",
    "yvo_(?:ac|at|rt)_[A-Za-z0-9_-]{20,}",
    // OpenAI, Anthropic and others: see isShape()
    "sk-[A-Za-z0-9_-]{20,}",
    // Stripe
    "[sr]k_(?:live|test)_[A-Za-z0-9]{10,}",
    "whsec_[A-Za-z0-9+/=]{20,}",
    // GitHub, GitLab
    "gh[opusr]_[A-Za-z0-9]{30,}",
    "github_pat_[A-Za-z0-9_]{30,}",
    "glpat-[A-Za-z0-9_-]{20,}",
    // Slack
    "xox[a-z]-[A-Za-z0-9-]{10,}",
    "xapp-[A-Za-z0-9-]{10,}",
    // AWS access key ids, Google
    "A(?:KIA|SIA)[A-Z0-9]{16}",
    "AIza[A-Za-z0-9_-]{35}",
    "ya29\\.[A-Za-z0-9_-]{20,}",
    "GOCSPX-[A-Za-z0-9_-]{20,}",
    // Shopify, HubSpot, Linear, Notion, DigitalOcean, Vault, Twilio, Mailgun
    "shp(?:at|ca|pa|ss)_[a-fA-F0-9]{32}",
    "pat-[a-z]{2}\\d-[a-f0-9-]{36}",
    "lin_(?:api|oauth)_[A-Za-z0-9]{30,}",
    "ntn_[A-Za-z0-9]{40,}",
    "do[opr]_v1_[a-f0-9]{64}",
    "hvs\\.[A-Za-z0-9_-]{20,}",
    "SK[a-f0-9]{32}",
    "key-[a-f0-9]{32}",
    // Telegram bots
    "\\d{8,10}:AA[A-Za-z0-9_-]{32,}",
    // npm, PyPI, Hugging Face, SendGrid
    "npm_[A-Za-z0-9]{36}",
    "pypi-[A-Za-z0-9_-]{50,}",
    "hf_[A-Za-z0-9]{30,}",
    "SG\\.[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{30,}",
  ].join("|")})`,
  "g",
);

/**
 * The checks SHAPES leaves out. A JWT has at least three parts; asked for in
 * the pattern, text full of `eyJ` without a dot would take quadratic time.
 * `sk-` also starts a slug ("sk-hotel-bratislava-centrum").
 */
function isShape(token: string): boolean {
  if (token.startsWith("eyJ")) return token.split(".").length >= 3;
  if (token.startsWith("sk-")) return /[A-Z]/.test(token) && /\d/.test(token);
  return true;
}

/** An HTTP authentication scheme and its credentials. */
const BEARER = /\b(bearer\s{1,3})([A-Za-z0-9._~+/-]{16,}=*)/gi;
const BASIC = /\b(basic\s{1,3})([A-Za-z0-9+/]{8,}={0,2})/gi;
const MIXED_CASE = /[a-z][A-Z]/;

/** `scheme://user:password@host`, up to the last "@" before the path. */
const URL_PASSWORD = /(:\/\/[^\s/?#@:"'<>\\]{0,256}:)([^\s/?#"'<>\\]{1,256})@/g;

/**
 * The end of a credential's name and the delimiter after it. Only finds
 * candidates: isSecret() decides, on the whole name.
 */
const ASSIGNMENT =
  /(?:pass(?:word|wort|wd|phrase|code)?|kennwort|contrase(?:n|ñ)a|wachtwoord|pwd?|secret|token|jwt|cvv2?|cvc2?|otp|authorization|cookie|credential|(?:security|verification|otp)[-_ ]?code|(?:api|access|account|auth|master|shared|subscription|private|signing|encryption|secret)[-_ ]?key)s?(?:[-_ ]?(?:hash|confirm|confirmation|repeat|value|pem|prod|production|staging|dev|test|live|\d{1,2}))?(?:\\*["'`])?[^\S\r\n]{0,3}(?:=>|[:=]|%3[ad])[^\S\r\n]{0,3}/gi;
const NAME_CHAR = /[A-Za-z0-9_-]/;
const OPENING_QUOTE = /(\\*)(["'`])/y;
const UNQUOTED = /[^\s"'`\\&<>|]+/y;
/** A header's value has spaces: up to the line's or the quote's end. */
const HEADER_VALUE = /[^\r\n"'`\\]+/y;
const LINE = /[^\r\n]*/y;
/** Unquoted words that say something about a credential instead of being one. */
const NOT_A_VALUE = /^(?:true|false|null|undefined|none|string|required|optional)$/i;

/** `name=value` in a URL's query or fragment, for names too common elsewhere. */
const URL_PARAMETER = /([?&#;])([A-Za-z0-9_.~-]{1,64})=([^&#\s"'<>\\]+)/g;
const URL_SECRET_NAME =
  /^(?:sig|signature|code|key|auth|sid|session|session_?id|ticket|assertion|x-(?:amz|goog)-(?:signature|credential))$/i;

/** `--password value` on a command line. */
const CLI_OPTION =
  /(--[a-z][a-z-]{0,40})([^\S\r\n]{1,3})("[^"\r\n]{1,256}"|'[^'\r\n]{1,256}'|[^\s"'`-][^\s"'`]*)/gi;
/** `<password>value</password>`. */
const XML_ELEMENT = /<([A-Za-z][\w:.-]{0,63})>([^<]{1,1024})<\//g;
/** "wohnung-berlin-2-zimmer": words joined by dashes, which a random id does not contain. */
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)+$/;
const SLUG_WORD = /(?:^|-)(?=[a-f]{0,40}[g-z])[a-z]{4,40}(?:-|$)/;

function sticky(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at;
  return pattern.exec(text);
}

/**
 * Where the string opened with `backslashes` + `quote` closes: at the next
 * quote with that many backslashes in front (`"` in JSON, `\"` in JSON inside
 * a JSON string). More of them belong to an escaped quote or to the value.
 */
function closingQuote(text: string, from: number, quote: string, backslashes: number): number {
  const period = 2 * (backslashes + 1);
  for (let i = text.indexOf(quote, from); i !== -1; i = text.indexOf(quote, i + 1)) {
    let run = 0;
    while (i - run > from && text[i - run - 1] === "\\") run++;
    if (run % period === backslashes) return i - backslashes;
  }
  return -1;
}

/** The value that starts at `at`, without its quotes: `[start, end)`. */
function valueRange(text: string, at: number, header: boolean): [number, number] | null {
  const quote = sticky(OPENING_QUOTE, text, at);
  if (quote) {
    const start = at + quote[0].length;
    const close = closingQuote(text, start, quote[2] as string, (quote[1] as string).length);
    // Cut off before the closing quote: the rest of the line is the value.
    return [start, close === -1 ? start + (sticky(LINE, text, start)?.[0].length ?? 0) : close];
  }
  // An object, an array, or a value already redacted.
  if (/[[{(]/.test(text[at] ?? "")) return null;
  const raw = sticky(header ? HEADER_VALUE : UNQUOTED, text, at)?.[0];
  if (raw === undefined) return null;
  // An encoded "&" ends it, and punctuation after it is the sentence's.
  const encodedAmp = raw.indexOf("%26");
  let length = encodedAmp === -1 ? raw.length : encodedAmp;
  while (length > 0 && /[\s,;.)\]}]/.test(raw[length - 1] as string)) {
    if (raw.endsWith(SECRET_TOKEN, length)) break;
    length--;
  }
  const value = raw.slice(0, length);
  return NOT_A_VALUE.test(value) ? null : [at, at + value.length];
}

function stripAssignments(text: string): string {
  let out = "";
  let last = 0;
  ASSIGNMENT.lastIndex = 0;
  for (let m = ASSIGNMENT.exec(text); m !== null; m = ASSIGNMENT.exec(text)) {
    let start = m.index;
    const floor = Math.max(last, start - MAX_NAME_LENGTH);
    while (start > floor && NAME_CHAR.test(text[start - 1] as string)) start--;
    // The name ends at the delimiter: cut the closing quote and spaces off.
    const name = text
      .slice(start, ASSIGNMENT.lastIndex)
      .replace(/\s*(?:=>|[:=]|%3[ad])\s*$/i, "")
      .replace(/\\*["'`]$/, "");
    const at = ASSIGNMENT.lastIndex;
    const cookie = /cookie$/i.test(name);
    // Told apart here, before the value is read: a name that never holds a
    // credential would otherwise read the rest of the text at every match.
    if (cookie && !text.slice(at, at + 256).includes("=")) continue;
    if (HARMLESS_TOKEN.test(name.toLowerCase().replace(/[^a-z0-9]/g, ""))) continue;
    const authorization = /authorization$/i.test(name);
    if (
      authorization &&
      !AUTHORIZATION_VALUE.test(text.slice(at, at + 64).replace(/^\\*["'`]/, ""))
    ) {
      continue;
    }
    const range = valueRange(text, at, cookie || authorization);
    if (!range) continue;
    const value = text.slice(...range);
    if (!isSecret(name, value) || isCount(name, value)) continue;
    out += text.slice(last, range[0]) + SECRET_TOKEN;
    last = range[1];
    ASSIGNMENT.lastIndex = last;
  }
  return last === 0 ? text : out + text.slice(last);
}

function stripShapes(text: string): string {
  return (
    text
      .replace(PRIVATE_KEY, SECRET_TOKEN)
      .replace(SHAPES, (match, before: string, token: string) =>
        isShape(token) ? before + SECRET_TOKEN : match,
      )
      // "bearer certificateholders" and "basic understanding" are words.
      .replace(BEARER, (match, scheme: string, token: string) =>
        /\d/.test(token) || MIXED_CASE.test(token) ? scheme + SECRET_TOKEN : match,
      )
      .replace(BASIC, (match, scheme: string, token: string) =>
        token.endsWith("=") || MIXED_CASE.test(token) ? scheme + SECRET_TOKEN : match,
      )
      .replace(URL_PASSWORD, `$1${SECRET_TOKEN}@`)
  );
}

/** `text` with every credential in it replaced by SECRET_TOKEN. */
export function stripSecrets(text: string): string {
  return stripAssignments(stripShapes(text))
    .replace(URL_PARAMETER, (match, before: string, name: string, value: string) =>
      URL_SECRET_NAME.test(name) &&
      value.length >= MIN_TOKEN_LENGTH &&
      /\d/.test(value) &&
      !(SLUG.test(value) && SLUG_WORD.test(value))
        ? `${before}${name}=${SECRET_TOKEN}`
        : match,
    )
    .replace(CLI_OPTION, (match, option: string, space: string, value: string) =>
      isSecret(option, value) ? option + space + SECRET_TOKEN : match,
    )
    .replace(XML_ELEMENT, (match, name: string, value: string) =>
      isSecret(name, value) ? `<${name}>${SECRET_TOKEN}</` : match,
    );
}
