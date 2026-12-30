import { describe, expect, it } from "vitest";
import { acceptIban } from "../pii-numbers.js";
import { stripPiiString } from "../pii.js";
import { prng } from "./pii-id-corpus.js";
import {
  BENIGN,
  CARD_FORMATS,
  LABELLED_FORMATS,
  LABELS,
  PHONE_CONTEXTS,
  PHONE_FORMATS,
  fill,
} from "./pii-number-corpus.js";

/**
 * #189-#193 in both directions, on seeded synthetic numbers: the formats that
 * are redacted, whole and nothing else with them, and the numbers that are
 * kept.
 */
const strip = (text: string) => stripPiiString(text, "sdk").result;

function misses(cases: Array<[input: string, expected: string]>): string[] {
  return cases
    .filter(([input, expected]) => strip(input) !== expected)
    .map(([input]) => `${JSON.stringify(input)} -> ${JSON.stringify(strip(input))}`);
}

describe("phone numbers (#189)", () => {
  const r = prng(189);
  it.each(PHONE_FORMATS)("%s, in every context", (format) => {
    const cases = PHONE_CONTEXTS.flatMap((context) =>
      Array.from({ length: 25 }, (): [string, string] => [
        context(fill(r, format)),
        context("[PHONE_REDACTED]"),
      ]),
    );
    expect(misses(cases)).toEqual([]);
  });

  it.each(LABELLED_FORMATS)("%s after a label only", (format) => {
    const cases = LABELS.flatMap((label) =>
      Array.from({ length: 25 }, (): [string, string] => [
        label(fill(r, format)),
        label("[PHONE_REDACTED]"),
      ]),
    );
    expect(misses(cases)).toEqual([]);
  });
});

describe("card numbers (#190)", () => {
  const r = prng(190);
  it.each(CARD_FORMATS)("%s", (_name, generate) => {
    const cases = Array.from({ length: 200 }, (): [string, string] => [
      `Card ${generate(r)}, thanks`,
      "Card [CC_REDACTED], thanks",
    ]);
    expect(misses(cases)).toEqual([]);
  });

  it("a card after another number or before one", () => {
    expect(strip("1234 4111 1111 1111 1111")).toBe("1234 [CC_REDACTED]");
    expect(strip("4111 1111 1111 1111 2027")).toBe("[CC_REDACTED] 2027");
  });
});

describe("numbers that are neither are kept (#189-#192)", () => {
  const r = prng(192);
  it.each(Object.entries(BENIGN))("%s", (_name, generate) => {
    const cases = Array.from({ length: 5_000 }, () => generate(r)).map(
      (value): [string, string] => [value, value],
    );
    expect(misses(cases)).toEqual([]);
  });
});

describe("IBANs (#191)", () => {
  /** Synthetic: the example numbers of the SWIFT registry and of banks' docs. */
  const IBANS = [
    "DE89 3704 0044 0532 0130 00",
    "GB82 WEST 1234 5698 7654 32",
    "FR14 2004 1010 0505 0001 3M02 606",
    "BE68 5390 0754 7034",
    "NO93 8601 1117 947",
    "CH93 0076 2011 6238 5295 7",
    "NL91 ABNA 0417 1643 00",
    "ES91 2100 0418 4502 0005 1332",
    "IT60 X054 2811 1010 0000 0123 456",
    "PL61 1090 1014 0000 0712 1981 2874",
    "AT61 1904 3002 3457 3201",
    "PT50 0002 0123 1234 5678 9015 4",
    "SE45 5000 0000 0583 9825 7466",
    "FI21 1234 5600 0007 85",
    "DK50 0040 0440 1162 43",
    "IE29 AIBK 9311 5212 3456 78",
    "LU28 0019 4006 4475 0000",
    "MT84 MALT 0110 0001 2345 MTLC AST0 01S",
    "TR33 0006 1005 1978 6457 8413 26",
    "SA03 8000 0000 6080 1016 7519",
    "BR18 0036 0305 0000 1000 9795 493C 1",
  ];

  it.each(IBANS)("%s, grouped, compact, lower case and before a word", (iban) => {
    const compact = iban.replace(/ /g, "");
    for (const text of [iban, compact, compact.toLowerCase()]) {
      expect(strip(`pay ${text}.`)).toBe("pay [IBAN_REDACTED].");
      expect(strip(`pay ${text} Bank today`)).toBe("pay [IBAN_REDACTED] Bank today");
    }
  });

  it.each([
    ["a wrong check digit", "DE88370400440532013000"],
    ["a country without IBANs", "US64SVBKUS6S3300958879"],
    ["one digit too few", "DE8937040044053201300"],
  ])("not %s", (_name, value) => {
    expect(acceptIban(value)).toBe(0);
  });

  it("cuts none of 600 000 random hex ids", { timeout: 60_000 }, () => {
    const r = prng(191);
    const cut: string[] = [];
    for (const length of [16, 24, 32]) {
      for (let i = 0; i < 200_000; i++) {
        let id = "";
        while (id.length < length) id += "0123456789abcdef"[Math.floor(r() * 16)];
        if (strip(id).includes("IBAN")) cut.push(id);
      }
    }
    expect(cut).toEqual([]);
  });
});
