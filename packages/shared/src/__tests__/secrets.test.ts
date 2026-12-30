import { describe, expect, it } from "vitest";
import { redactSecretField, stripPiiString } from "../pii.js";
import { SECRET_TOKEN, stripSecrets } from "../secrets.js";
import { ID_KINDS, prng } from "./pii-id-corpus.js";

const S = "[SECRET_REDACTED]";
const strip = (text: string) => stripPiiString(text, "sdk").result;
/** Synthetic, and assembled here so that no secret scanner takes them for real. */
const alnum = (n: number) => "aB3dE5fG7h".repeat(Math.ceil(n / 10)).slice(0, n);
const JWT = `eyJ${alnum(20)}.eyJ${alnum(40)}.${alnum(43)}`;

describe("credentials by field name", () => {
  it.each([
    ["password", "hunter2"],
    ["dbPassword", "with a space"],
    ["PASSWORT", "geheim"],
    ["user_pwd", 1234],
    ["pass", "hunter2"],
    ["secret", "x"],
    ["client_secret", "x"],
    ["apiKey", "x"],
    ["APIKey", "x"],
    ["x-api-key", "x"],
    ["OPENAI_API_KEY", "x"],
    ["secretAccessKey", "x"],
    ["privateKey", "x"],
    ["accessToken", "abc"],
    ["refresh_token", "abc"],
    ["Authorization", "Basic abc"],
    ["credentials", "a:b"],
    ["token", alnum(16)],
    ["deviceToken", alnum(16)],
    ["cvv", 123],
    ["otp", "123456"],
    ["Cookie", "sid=abc"],
    ["set-cookie", "sid=abc; Path=/"],
  ])("%s", (name, value) => {
    expect(redactSecretField(name, value)).toEqual({ value: S, redacted: true });
  });

  it.each([
    ["password", true],
    ["password", null],
    ["password", ""],
    ["password", { type: "string" }],
    ["password_required", "yes"],
    ["passwordless", "yes"],
    ["token", "USDC"],
    ["tokens", 512],
    ["max_tokens", 1024],
    ["token_count", 12],
    ["nextPageToken", alnum(40)],
    ["continuation_token", alnum(40)],
    ["key", "value"],
    ["publicKey", "x"],
    ["compass", "north"],
    ["pass", "ski pass"],
    ["passport", "x"],
    ["cookie", "chocolate chip"],
    ["session_id", alnum(20)],
    ["author", "Kafka"],
    ["secretary", "Kim"],
  ])("leaves %s: %j", (name, value) => {
    expect(redactSecretField(name, value)).toEqual({ value, redacted: false });
  });

  it("redacts the strings directly inside an array and keeps its objects", () => {
    const inner = { a: 1 };
    const { value } = redactSecretField("passwords", ["a", inner, 5]);
    expect(value).toEqual([S, inner, S]);
    expect((value as unknown[])[1]).toBe(inner);
  });
});

describe("credentials by shape", () => {
  it.each([
    ["JWT", JWT],
    ["yavio", `yav_${"0a1b2c3d".repeat(8)}`],
    ["openai", `sk-proj-${alnum(40)}`],
    ["anthropic", `sk-ant-api03-${alnum(40)}`],
    ["stripe", `sk_${"live"}_${alnum(24)}`],
    ["stripe webhook", `whsec_${alnum(32)}`],
    ["github", `ghp_${alnum(36)}`],
    ["github fine-grained", `github_pat_${alnum(60)}`],
    ["gitlab", `glpat-${alnum(20)}`],
    ["slack", `xoxb-${"1234567890-".repeat(2)}${alnum(24)}`],
    ["aws", `AKIA${"ABCDEFGH23456789"}`],
    ["google", `AIza${alnum(35)}`],
    ["npm", `npm_${alnum(36)}`],
    ["hugging face", `hf_${alnum(34)}`],
    ["sendgrid", `SG.${alnum(22)}.${alnum(43)}`],
  ])("%s", (_name, secret) => {
    expect(strip(secret)).toBe(S);
    expect(strip(`use ${secret}, please`)).toBe(`use ${S}, please`);
    expect(strip(JSON.stringify({ note: secret }))).toBe(JSON.stringify({ note: S }));
  });

  it("private keys, also cut off or with escaped line breaks", () => {
    const head = `-----BEGIN RSA ${"PRIVATE"} KEY-----`;
    const tail = `-----END RSA ${"PRIVATE"} KEY-----`;
    expect(strip(`a ${head}\nMIIE\n${tail} b`)).toBe(`a ${S} b`);
    expect(strip(`a ${head}\\nMIIE\\n${tail} b`)).toBe(`a ${S} b`);
    expect(strip(`a ${head}\nMIIE`)).toBe(`a ${S}`);
  });

  it.each([
    [`Bearer ${alnum(20)}`, `Bearer ${S}`],
    ["authorization is Basic dXNlcjpwYXNz", `authorization is Basic ${S}`],
    ["postgres://app:p@ss@db.example.com/x", `postgres://app:${S}@db.example.com/x`],
    ["redis://:geheim@localhost:6379", `redis://:${S}@localhost:6379`],
  ])("%s", (text, expected) => {
    expect(strip(text)).toBe(expected);
  });
});

describe("credentials assigned inside a string", () => {
  it.each([
    ["password=hunter2", `password=${S}`],
    ["Password: hunter2.", `Password: ${S}.`],
    ["My API key: abc123, thanks", `My API key: ${S}, thanks`],
    ["DB_PASSWORD='two words' next", `DB_PASSWORD='${S}' next`],
    ["https://x.test/?a=1&access_token=abc&b=2", `https://x.test/?a=1&access_token=${S}&b=2`],
    ["https://x.test/#id_token=abc", `https://x.test/#id_token=${S}`],
    [
      "https://x.test/?next=%2Fa%3Faccess_token%3Dabc%26b%3D2",
      `https://x.test/?next=%2Fa%3Faccess_token%3D${S}%26b%3D2`,
    ],
    [`https://x.test/?sig=${alnum(30)}&w=2`, `https://x.test/?sig=${S}&w=2`],
    [`https://x.test/?code=${alnum(30)}`, `https://x.test/?code=${S}`],
    [`Authorization: Bearer ${alnum(20)}\nAccept: */*`, `Authorization: ${S}\nAccept: */*`],
    ["Cookie: a=1; b=2\nAccept: */*", `Cookie: ${S}\nAccept: */*`],
    [
      `curl -H "Authorization: Token abc" https://x.test`,
      `curl -H "Authorization: ${S}" https://x.test`,
    ],
    ['{"password":"a\\"b","n":1}', `{"password":"${S}","n":1}`],
    ['{"password": 1234, "n": 1}', `{"password": ${S}, "n": 1}`],
    ['{"password":"cut off', `{"password":"${S}`],
  ])("%s", (text, expected) => {
    expect(strip(text)).toBe(expected);
  });

  it("at every level of JSON inside JSON, whatever the value contains", () => {
    for (const secret of ["simple", 'with "quotes"', "back\\slash", "ends in \\", "a, b & c"]) {
      let text = JSON.stringify({ password: secret, city: "Berlin" });
      let expected = JSON.stringify({ password: S, city: "Berlin" });
      for (let level = 0; level < 4; level++) {
        expect(strip(text)).toBe(expected);
        text = JSON.stringify({ text });
        expected = JSON.stringify({ text: expected });
      }
    }
  });

  it.each([
    "I forgot my password",
    "password: required",
    '{"password":null,"token":"USDC"}',
    '{"password":{"type":"string"}}',
    `?pageToken=${alnum(30)}&page=2`,
    "?code=SUMMER24&key=wedding-photographer-berlin",
    "basic understanding of bearer certificateholders",
    "sk-hotel-bratislava-centrum-2024",
    "cookie: chocolate chip",
    "http://localhost:3000/@user",
    "max_tokens=1024",
  ])("leaves %s", (text) => {
    expect(stripPiiString(text, "sdk")).toEqual({ result: text, redacted: false });
  });
});

it("a redacted string stays as it is on the second pass (SDK, then ingest)", () => {
  const text = `password=x {"apiKey":"y"} Bearer ${alnum(20)} Authorization: Basic abc`;
  const once = strip(text);
  expect(once).not.toBe(text);
  expect(stripPiiString(once, "ingest")).toEqual({ result: once, redacted: false });
});

it("does not cut ids", () => {
  const r = prng(7);
  for (const generate of Object.values(ID_KINDS)) {
    for (let i = 0; i < 2_000; i++) {
      expect(strip((generate as (r: () => number) => string)(r))).not.toContain(S);
    }
  }
});

it.each([
  "pagetoken=",
  "cookie:",
  "cookie:=",
  "token=",
  "token='a ",
  'password=\\"',
  "password=,,,,,,,,x ",
  ",",
  "eyJaaaaaaaaaaaa-",
  "eyJaaaaaaaaaaaa.-",
  "sk-",
  "://a:",
  "://a@",
  "?key=",
  "bearer ",
  "SG.aaaaaaaaaaaaaaaaaaaa-",
  "-----BEGIN PRIVATE KEY-----",
  "a",
  "\\",
])("takes linear time on repeated %j", (unit) => {
  const time = (length: number) => {
    const text = `password=${unit.repeat(Math.ceil(length / unit.length))}x`;
    const start = performance.now();
    stripPiiString(text, "sdk");
    return performance.now() - start;
  };
  // 400 KB: a quadratic pattern takes minutes, a linear one a few ms.
  expect(time(400_000)).toBeLessThan(1_500);
});

describe("more names, shapes and places", () => {
  const VALUE = "Tr0ub4dor-3xyz";
  const HEX = "a1b2c3d4e5f60718293a4b5c6d7e8f90";

  it.each([
    "password1",
    "password_confirmation",
    "passwordHash",
    "client_secret_value",
    "OPENAI_API_KEY_PROD",
    "Kennwort",
    "contraseña",
    "db_pass",
    "accountKey",
    "Ocp-Apim-Subscription-Key",
    "connectionString",
    "otpCode",
    "security_code",
  ])("redacts the field %s", (name) => {
    expect(redactSecretField(name, VALUE)).toEqual({ value: SECRET_TOKEN, redacted: true });
  });

  it.each([
    ["authorization", "approved"],
    ["authorization", "pending review by the bank"],
    ["api_keys", 5],
    ["credentials", "12"],
    ["boarding_pass", "gate-4"],
    ["password_strength", "strong"],
    ["passport", "C01X00T47"],
    ["secretary", "Jane"],
  ])("keeps %s: %s", (name, value) => {
    expect(redactSecretField(name, value)).toEqual({ value, redacted: false });
    expect(stripSecrets(`${name}: ${value}`)).toBe(`${name}: ${value}`);
  });

  it.each([
    `yvo_at_${HEX}${HEX}`,
    `yvo_rt_${HEX}${HEX}`,
    `shpat_${HEX}`,
    `pat-eu1-${HEX.slice(0, 8)}-1111-2222-3333-${HEX.slice(0, 12)}`,
    `lin_api_${HEX}AbCd`,
    `ntn_${HEX}AbCdEfGh`,
    `dop_v1_${HEX}${HEX}`,
    `hvs.CAESI${HEX}`,
    `SK${HEX}`,
    `key-${HEX}`,
    `123456789:AA${alnum(33)}`,
  ])("redacts %s in a sentence", (token) => {
    expect(stripSecrets(`I use ${token} for this.`)).toBe(`I use ${SECRET_TOKEN} for this.`);
  });

  it.each([
    ["app --password hunter22 --verbose", "app --password [SECRET_REDACTED] --verbose"],
    ["app --api-key 'a b c' run", "app --api-key [SECRET_REDACTED] run"],
    ["<password>hunter22</password>", "<password>[SECRET_REDACTED]</password>"],
    // A password may contain a ";", so the value runs up to the next space.
    ["AccountKey=abc123==;Suffix=x next", "AccountKey=[SECRET_REDACTED] next"],
    ["Kennwort: hunter22", "Kennwort: [SECRET_REDACTED]"],
  ])("redacts %s", (text, expected) => {
    expect(stripSecrets(text)).toBe(expected);
    expect(stripSecrets(expected)).toBe(expected);
  });

  it.each([
    "app --password --verbose",
    "app --page 2 --city Berlin",
    "<title>My password manager</title>",
    "https://example.com/a?key=wohnung-berlin-2-zimmer",
    "https://example.com/a?signature=collection-2026-winter",
  ])("keeps %s", (text) => {
    expect(stripSecrets(text)).toBe(text);
  });

  it.each([
    "authorization: ",
    "authorization: aaaaaaaaaaaaaaaaaaaa ",
    "--a ",
    "<password>a",
    "?key=a-",
  ])("stays linear on a long run of %j", (part) => {
    const started = performance.now();
    stripSecrets(part.repeat(Math.ceil(400_000 / part.length)));
    expect(performance.now() - started).toBeLessThan(1500);
  });
});
