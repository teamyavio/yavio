/**
 * Seeded, synthetic numbers for #189-#193: phone and card formats that are
 * redacted, and numbers that are neither. A `#` is a random digit, `9` one
 * from 2-9; everything else stands for itself.
 */
type Random = () => number;
const int = (r: Random, lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
const pad = (n: number, width: number) => String(n).padStart(width, "0");
export const fill = (r: Random, shape: string) =>
  shape.replace(/#/g, () => String(int(r, 0, 9))).replace(/\?/g, () => String(int(r, 2, 9)));

/** Every format is redacted whole, in every context below. */
export const PHONE_FORMATS = [
  // Germany, Austria, Switzerland
  "0171 ?######",
  "0171/?######",
  "0171 / ?######",
  "0171-?######",
  "0171 ?## ## ##",
  "0171 ?## ####",
  "0171 ?### ###",
  "0151 ?#######",
  "030 ?#######",
  "030/?#######",
  "030 ?### ####",
  "(030) ?### ####",
  "(030) ?#######",
  "030 ?####-##",
  "0231 ?#####",
  "07141 ?#####",
  "07141/?#####",
  "044 ?## ## ##",
  "01 ?######",
  "0664 ?######",
  "+49 30 ?#######",
  "+49 30 ?### ####",
  "+49 (0)30 ?#######",
  "+49 (30) ?#######",
  "+49-30-?#######",
  "+49/171/?######",
  "+49 171 ?## ## ##",
  "0049 30 ?#######",
  "+4930?#######",
  "+41 44 ?## ## ##",
  "+43 1 ?######",
  "+43 664 ?######",
  // United Kingdom, Ireland
  "020 ?### ####",
  "07?## ?#####",
  "07?## ### ###",
  "07?########",
  "+44 20 ?### ####",
  "+44 7?## ######",
  "+44 (0)20 ?### ####",
  "+353 1 ?## ####",
  // France, Belgium, Netherlands, Luxembourg
  "06 ?# ## ## ##",
  "06.?#.##.##.##",
  "06-?#-##-##-##",
  "+33 6 ?# ## ## ##",
  "+33 (0)6 ?# ## ## ##",
  "02 ?## ## ##",
  "0470 ?# ## ##",
  "+32 2 ?## ## ##",
  "+32 470 ?# ## ##",
  "06 ?#######",
  "06-?#######",
  "020 ?## ####",
  "+31 6 ?#######",
  "+31 20 ?## ####",
  // Spain, Portugal, Italy, Poland, Czechia, Nordics
  "+34 6## ?# ## ##",
  "+34 91 ?## ## ##",
  "+351 91# ?## ###",
  "+39 06 ?### ####",
  "+39 3## ?## ####",
  "+48 5## ?## ###",
  "+420 6## ?## ###",
  "+45 ?# ## ## ##",
  "+46 70 ?## ## ##",
  "+47 ?## ## ###",
  "+358 40 ?## ####",
  // North America and others
  "(???) ?##-####",
  "???-?##-####",
  "???.?##.####",
  "???????###",
  "1?????#####",
  "+1 ??? ?## ####",
  "+1 (???) ?##-####",
  "+1.??????####",
  "+91 9#### #####",
  "+81 3-?###-####",
  "+61 4## ### ###",
  "+55 11 9####-####",
  "+971 50 ?## ####",
  "+65 ?### ####",
  // Extensions
  "??????####x12",
  "???-?##-#### ext. 345",
  "(???) ?##-#### x 12",
  "+49 30 ?#######, ext 12",
  "030 ?####### Durchwahl 12",
];

/** Too ambiguous alone: only after a label such as `Tel:`. */
export const LABELLED_FORMATS = [
  "6## ?# ## ##",
  "9# ?## ## ##",
  "5## ?## ###",
  "?# ## ## ##",
  "???-####",
  "??? ####",
  "???####",
];

export const PHONE_CONTEXTS: Array<(n: string) => string> = [
  (n) => n,
  (n) => `call ${n}.`,
  (n) => `Reach me at ${n}, or by mail`,
  (n) => `(${n})`,
  (n) => JSON.stringify({ phone: n, city: "Berlin" }),
  (n) => JSON.stringify({ text: JSON.stringify({ contact: n }) }),
  (n) => `Contact:\n${n}\nBerlin`,
  (n) => `${n} 10:30`,
];

export const LABELS: Array<(n: string) => string> = [
  (n) => `Tel: ${n}`,
  (n) => `Tel. ${n}`,
  (n) => `tel ${n}.`,
  (n) => `Phone number: ${n}, Mon-Fri`,
  (n) => `Fax ${n}`,
  (n) => JSON.stringify({ phone: n, city: "Madrid" }),
  (n) => JSON.stringify({ text: JSON.stringify({ mobile: n }) }),
];

function withLuhn(r: Random, prefix: string, length: number): string {
  let digits = prefix;
  while (digits.length < length - 1) digits += String(int(r, 0, 9));
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let n = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 0) n = n * 2 > 9 ? n * 2 - 9 : n * 2;
    sum += n;
  }
  return digits + String((10 - (sum % 10)) % 10);
}
const group = (digits: string, sizes: number[], sep: string) =>
  sizes
    .map((size, i) => {
      const at = sizes.slice(0, i).reduce((a, b) => a + b, 0);
      return digits.slice(at, at + size);
    })
    .join(sep);

/** [name, issuer prefix, length, groupings] */
const CARDS: Array<[string, string, number, number[][]]> = [
  ["Visa", "4", 16, [[4, 4, 4, 4]]],
  ["Visa, 13 digits", "4", 13, [[4, 3, 3, 3]]],
  ["Visa, 19 digits", "4", 19, [[4, 4, 4, 4, 3]]],
  ["Mastercard", "52", 16, [[4, 4, 4, 4]]],
  ["Mastercard, 2-series", "2300", 16, [[4, 4, 4, 4]]],
  ["American Express", "37", 15, [[4, 6, 5]]],
  ["Diners Club", "36", 14, [[4, 6, 4]]],
  ["Discover", "6011", 16, [[4, 4, 4, 4]]],
  ["JCB", "3530", 16, [[4, 4, 4, 4]]],
  [
    "UnionPay, 19 digits",
    "62",
    19,
    [
      [4, 4, 4, 4, 3],
      [6, 13],
    ],
  ],
  [
    "Maestro, 19 digits",
    "6759",
    19,
    [
      [4, 4, 4, 4, 3],
      [8, 11],
    ],
  ],
];
export const CARD_FORMATS: Array<[string, (r: Random) => string]> = CARDS.flatMap(
  ([name, prefix, length, groupings]) => [
    [name, (r: Random) => withLuhn(r, prefix, length)] as [string, (r: Random) => string],
    ...groupings.flatMap((sizes) =>
      [" ", "-", "\u00a0"].map(
        (sep) =>
          [
            `${name}, ${sizes.join("-")} with ${JSON.stringify(sep)}`,
            (r: Random) => group(withLuhn(r, prefix, length), sizes, sep),
          ] as [string, (r: Random) => string],
      ),
    ),
  ],
);

const date = (r: Random) => [int(r, 1990, 2035), int(r, 1, 12), int(r, 1, 28)] as const;
const price = (r: Random, sep: string) =>
  `${int(r, 1, 999)}${sep}${pad(int(r, 0, 999), 3)}${sep}${pad(int(r, 0, 999), 3)}`;
function isbn13(r: Random): string {
  const digits = fill(r, "97") + int(r, 8, 9) + fill(r, "#########");
  const sum = [...digits].reduce((a, d, i) => a + Number(d) * (i % 2 ? 3 : 1), 0);
  return digits + ((10 - (sum % 10)) % 10);
}

/** Numbers that are neither: kept, whole, in all but the documented cases. */
export const BENIGN: Record<string, (r: Random) => string> = {
  "epoch seconds": (r) => String(int(r, 1_000_000_000, 1_999_999_999)),
  "epoch seconds in JSON": (r) => `{"created":${int(r, 1_000_000_000, 1_999_999_999)}}`,
  "epoch milliseconds": (r) => String(int(r, 1_000_000_000_000, 1_999_999_999_999)),
  "ISBN-13": isbn13,
  "ISBN-13 with dashes": (r) => group(isbn13(r), [3, 1, 2, 6, 1], "-"),
  "19-digit id from 1": (r) => `1${fill(r, "##################")}`,
  "18-digit id from 1": (r) => `1${fill(r, "#################")}`,
  "ISO dates": (r) => {
    const [a, b] = [date(r), date(r)];
    return `${a[0]}-${pad(a[1], 2)}-${pad(a[2], 2)} ${b[0]}-${pad(b[1], 2)}-${pad(b[2], 2)}`;
  },
  "ISO date and time": (r) => {
    const [y, m, d] = date(r);
    return `${y}-${pad(m, 2)}-${pad(d, 2)} ${pad(int(r, 0, 23), 2)}:${pad(int(r, 0, 59), 2)}:00`;
  },
  "dates, day first": (r) => {
    const [a, b] = [date(r), date(r)];
    return `${pad(a[2], 2)}.${pad(a[1], 2)}.${a[0]} - ${pad(b[2], 2)}.${pad(b[1], 2)}.${b[0]}`;
  },
  "dates, day first, dashes": (r) => {
    const [a, b] = [date(r), date(r)];
    return `${pad(a[2], 2)}-${pad(a[1], 2)}-${a[0]} ${pad(b[2], 2)}-${pad(b[1], 2)}-${b[0]}`;
  },
  "dates, slashes": (r) => {
    const [a, b] = [date(r), date(r)];
    return `${pad(a[1], 2)}/${pad(a[2], 2)}/${a[0]} ${pad(b[1], 2)}/${pad(b[2], 2)}/${b[0]}`;
  },
  "time range": (r) =>
    `${pad(int(r, 0, 23), 2)}:${pad(int(r, 0, 59), 2)}-${pad(int(r, 0, 23), 2)}:${pad(int(r, 0, 59), 2)}`,
  "amount, spaces": (r) => `${price(r, " ")} EUR`,
  "amount, dots": (r) => `${price(r, ".")} EUR`,
  "amount, commas": (r) => `$${price(r, ",")}`,
  "signed round amount": (r) => `+${int(r, 1, 99)} ${int(r, 0, 9)}00 000`,
  "signed millions": (r) => `+${int(r, 1, 99)} 000 000`,
  "prices in a row": (r) =>
    Array.from({ length: 4 }, () => `${int(r, 1, 999)}.${pad(int(r, 0, 99), 2)}`).join(" "),
  "years in a row": (r) => Array.from({ length: 4 }, () => int(r, 1950, 2035)).join(" "),
  coordinates: (r) =>
    `${int(r, -89, 89)}.${fill(r, "######")}, ${int(r, -179, 179)}.${fill(r, "######")}`,
  "signed coordinates": (r) => `+${int(r, 10, 89)}.${fill(r, "#######")}`,
  "IP address": (r) => Array.from({ length: 4 }, () => int(r, 1, 255)).join("."),
  dimensions: (r) =>
    `${int(r, 100, 4000)}x${int(r, 100, 4000)} ${int(r, 10, 99)} x ${int(r, 10, 99)}`,
  "zero-padded list": (r) => Array.from({ length: 5 }, () => pad(int(r, 1, 99), 3)).join(" "),
  "numbers of a drawing": (r) => Array.from({ length: 24 }, () => int(r, -999, 999)).join(" "),
  "numbers of a table": (r) => Array.from({ length: 12 }, () => int(r, 10, 999)).join(" "),
  "numbers in an array": (r) =>
    JSON.stringify(Array.from({ length: 12 }, () => int(r, -99_999, 999_999))),
  "decimals in a row": (r) =>
    Array.from({ length: 10 }, () => (int(r, -99_999, 99_999) / 100).toFixed(2)).join(" "),
  "seven digits": (r) => fill(r, "?######"),
  "three groups of three": (r) => fill(r, "?## ### ###"),
  "part number": (r) => `${fill(r, "?##")}-${fill(r, "####")}`,
  "order id, 8 digits": (r) => `ORD-${fill(r, "########")}`,
};
