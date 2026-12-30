/**
 * Checks behind the number patterns of pii.ts. A pattern finds a candidate,
 * and an `accept` function says how many of its leading characters are the
 * number: 0 for none, fewer than all when the candidate ran into the text
 * after it (`BE68 5390 0754 7034 Bank`, `4111 1111 1111 1111 12/27`).
 */

/**
 * The end of every digit group of `text` with the digits up to it, longest
 * first. A number ends where a group ends, never inside one.
 */
function groupEnds(text: string): Array<{ end: number; digits: string }> {
  const ends: Array<{ end: number; digits: string }> = [];
  let digits = "";
  for (const m of text.matchAll(/\d+/g)) {
    digits += m[0];
    ends.unshift({ end: m.index + m[0].length, digits });
  }
  return ends;
}

/**
 * Luhn algorithm: whether a digit string is a plausible card number. Keeps
 * digit runs that are not card numbers (years, order numbers) intact.
 */
export function passesLuhn(digits: string): boolean {
  let sum = 0;
  let alternate = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = Number.parseInt(digits[i] as string, 10);
    if (alternate) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alternate = !alternate;
  }
  return sum % 10 === 0;
}

/**
 * Whether a card network issues numbers with this prefix and length (#190).
 * Broad on purpose (all of 50 and 56-69 is Maestro and its neighbours), but
 * it leaves out ISBN-13 (978, 979), an epoch in milliseconds (13 digits from
 * 1) and 17-19-digit ids that start with 1, of which Luhn lets every tenth
 * through.
 */
function hasIssuer(digits: string): boolean {
  const n = digits.length;
  const p2 = Number(digits.slice(0, 2));
  const p4 = Number(digits.slice(0, 4));
  if (digits[0] === "4") return n === 13 || n === 16 || n === 18 || n === 19; // Visa
  if ((p2 >= 51 && p2 <= 55) || (p4 >= 2221 && p4 <= 2720)) return n === 16; // Mastercard
  if (p2 === 34 || p2 === 37) return n === 15; // American Express
  if (p2 === 30 || p2 === 36 || p2 === 38 || p2 === 39) return n >= 14; // Diners Club
  if (p4 >= 3528 && p4 <= 3589) return n >= 16; // JCB
  // Maestro, Discover, UnionPay, RuPay, Elo, Hipercard, Verve
  if (p2 === 50 || (p2 >= 56 && p2 <= 69)) return true;
  // UnionPay and RuPay, Mir, Troy, Uzcard, Humo
  if (p2 === 81 || p2 === 82 || (p4 >= 2200 && p4 <= 2204)) return n >= 16;
  if (p4 === 9792 || p4 === 8600 || p4 === 9860) return n === 16;
  return n === 15 && (digits[0] === "1" || p4 === 2131); // UATP, JCB's old range
}

/**
 * How cards are grouped: 4, 6 or 8 digits first, then groups of three and
 * more, one separator throughout. Not dates (`24-03-2011 09-12-2013`), nor
 * the numbers of a drawing or a table (`-423 -140 -492 -281 -27`).
 */
const CARD_GROUPS = /^(?:\d+|(?:\d{4}|\d{6}|\d{8})([^\d]+)\d{3,}(?:\1\d{3,})*)$/;

/** 13-19 digits of a known issuer that pass Luhn, over whole groups (#190). */
export function acceptCard(candidate: string): number {
  for (const { end, digits } of groupEnds(candidate)) {
    if (digits.length < 13) return 0;
    if (
      digits.length <= 19 &&
      hasIssuer(digits) &&
      passesLuhn(digits) &&
      CARD_GROUPS.test(candidate.slice(0, end))
    ) {
      return end;
    }
  }
  return 0;
}

/**
 * The account part (BBAN) of every country's IBAN: digits (n), letters (a) or
 * either (c). SWIFT's IBAN registry, then the countries that use IBANs
 * without being in it.
 */
const IBAN_FORMATS =
  "AD8n12c AE19n AL8n16c AT16n AZ4a20c BA16n BE12n BG4a6n8c BH4a14c BI23n BR23n1a1c BY4c4n16c CH5n12c CR18n CY8n16c CZ20n DE18n DJ23n DK14n DO4c20n EE16n EG25n ES20n FI14n FK2a12n FO14n FR10n11c2n GB4a14n GE2a16n GI4a15c GL14n GR7n16c GT24c HN4a20n HR17n HU24n IE4a14n IL19n IQ4a15n IS22n IT1a10n12c JO4a4n18c KW4a22c KZ3n13c LB4n20c LC4a24c LI5n12c LT16n LU3n13c LV4a13c LY21n MC10n11c2n MD20c ME18n MK3n10c2n MN16n MR23n MT4a5n18c MU4a19n3a NI4a20n NL4a10n NO11n OM3n16c PK4a16c PL24n PS4a21c PT21n QA4a21c RO4a16c RS18n RU14n15c SA2n18c SC4a20n3a SD14n SE20n SI15n SK20n SM1a10n12c SO19n ST21n SV4a20n TL19n TN20n TR6n16c UA6n19c VA18n VG4a16n XK16n YE4a4n18c " +
  "AO21n BF2c22n BJ2c22n CF23n CG23n CI2c22n CM23n CV21n DZ22n GA23n GQ23n GW2c19n IR22n KM23n MA24n MG23n ML2c22n MZ21n NE2a22n SN2c22n TD23n TG2c22n";
const CHARACTER_CLASS = { n: "\\d", a: "[A-Z]", c: "[A-Z0-9]" } as const;

let ibanFormats: Map<string, { length: number; bban: RegExp }> | undefined;

function ibanFormat(country: string) {
  if (!ibanFormats) {
    ibanFormats = new Map();
    for (const entry of IBAN_FORMATS.split(" ")) {
      let length = 4;
      let source = "";
      for (const [, count, type] of entry.slice(2).matchAll(/(\d+)([nac])/g)) {
        length += Number(count);
        source += `${CHARACTER_CLASS[type as "n" | "a" | "c"]}{${count}}`;
      }
      ibanFormats.set(entry.slice(0, 2), { length, bban: new RegExp(`^${source}$`) });
    }
  }
  return ibanFormats.get(country);
}

/**
 * ISO 13616 IBAN check: a country that has IBANs, its length and format
 * (#191), and the number mod 97 (the first four characters moved to the end,
 * letters as 10..35) must be 1 (#90).
 */
export function acceptIban(candidate: string): number {
  const format = ibanFormat(candidate.slice(0, 2).toUpperCase());
  if (!format) return 0;
  let iban = "";
  let end = 0;
  while (end < candidate.length && iban.length < format.length) {
    const char = candidate[end++] as string;
    if (char !== " ") iban += char.toUpperCase();
  }
  if (iban.length < format.length || /[A-Za-z0-9]/.test(candidate[end] ?? "")) return 0;
  if (!format.bban.test(iban.slice(4))) return 0;
  let remainder = 0;
  for (const char of iban.slice(4) + iban.slice(0, 4)) {
    const value = /\d/.test(char) ? char : String(char.charCodeAt(0) - 55);
    for (const digit of value) remainder = (remainder * 10 + Number(digit)) % 97;
  }
  return remainder === 1 ? end : 0;
}

/** ITU country calling codes; the rest of a zone is three digits long. */
const CALLING_CODE =
  /^(?:1|7|2[07]|3[0-469]|4[013-9]|5[1-8]|6[0-6]|8[1246]|9[0-58]|(?:2[1-689]|3[578]|42|5[09]|6[7-9]|8[0578]|9[679])\d)/;

/**
 * A number with its country code, `+` or `00` in front, in whatever groups
 * (#189): a calling code that exists and 7-14 digits, 15 in all. Not
 * `+30 000 000` (an amount: no number starts with 00), nor `+48.8566123` (a
 * coordinate; `+49.17112345678`, as in WHOIS records, is one).
 */
export function acceptInternational(candidate: string): number {
  // The code stands in one group: not `009 068 044`.
  const national = candidate.replace(/^(?:\+|00)[ (]*/, "");
  for (const { end, digits } of groupEnds(candidate)) {
    const full = candidate[0] === "+" ? digits : digits.slice(2);
    const code = CALLING_CODE.exec(full)?.[0];
    if (!code || full.length > 15 || !/^\d+/.exec(national)?.[0].startsWith(code)) continue;
    const rest = full.slice(code.length);
    if (rest.startsWith("00")) continue;
    const decimal = /^\+\d+\.\d+$/.test(candidate.slice(0, end));
    // Zones 1 and 7 have ten digits: not `+71 100 000`.
    if (
      code === "1"
        ? /^[2-9]\d{9}$/.test(rest)
        : code === "7"
          ? rest.length === 10
          : rest.length >= (decimal ? 9 : 7)
    ) {
      return end;
    }
  }
  return 0;
}

/**
 * A national number with its trunk 0 in groups (#189): 9-12 digits. Groups of
 * one length that all start with 0 are a list (`010 020 030 040`).
 */
export function acceptNational(candidate: string): number {
  for (const { end, digits } of groupEnds(candidate)) {
    if (digits.length < 9) return 0;
    if (digits.length > 12) continue;
    const groups = candidate.slice(0, end).match(/\d+/g) ?? [];
    const list = groups.every((g) => g[0] === "0" && g.length === groups[0]?.length);
    return groups.length > 2 && list ? 0 : end;
  }
  return 0;
}

/** A number after `Tel:` and the like (#189): 7-12 digits, not a date. */
export function acceptLabelled(candidate: string): number {
  if (/^\d{4}-\d\d-\d\d/.test(candidate)) return 0;
  for (const { end, digits } of groupEnds(candidate)) {
    if (digits.length >= 7 && digits.length <= 12) return end;
  }
  return 0;
}
