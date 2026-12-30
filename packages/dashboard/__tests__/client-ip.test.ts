import { describe, expect, it } from "vitest";
import { clientIp, clientIpKey, networkOf, parseIp } from "../lib/security/client-ip";

const from = (headers: Record<string, string>) => ({ headers: new Headers(headers) });

describe("clientIp", () => {
  it("is the address our proxy added", () => {
    expect(clientIp(from({ "x-forwarded-for": "198.51.100.1, 203.0.113.7" }))).toBe("203.0.113.7");
  });

  it("falls back to other headers, then to unknown", () => {
    expect(clientIp(from({ "x-real-ip": "203.0.113.7" }))).toBe("203.0.113.7");
    expect(clientIp(from({ "cf-connecting-ip": "203.0.113.8" }))).toBe("203.0.113.8");
    expect(clientIp(from({}))).toBe("unknown");
  });
});

describe("parseIp", () => {
  it.each([
    ["203.0.113.7", "203.0.113.7"],
    ["203.0.113.7:4711", "203.0.113.7"],
    ["2001:db8::1", "2001:db8::1"],
    ["[2001:db8::1]:443", "2001:db8::1"],
    ["[2001:db8::1]", "2001:db8::1"],
    ["fe80::1%eth0", null],
    ["unknown", null],
    ["", null],
  ])("%s", (address, expected) => expect(parseIp(address)).toBe(expected));
});

describe("clientIpKey", () => {
  it.each([
    ["203.0.113.7", "203.0.113.7"],
    ["::ffff:203.0.113.7", "203.0.113.7"],
    ["2001:db8:1:2:3:4:5:6", "2001:db8:1:2::/64"],
    ["2001:db8:1:2::9", "2001:db8:1:2::/64"],
    ["2001:DB8:1:2:0:0:0:9", "2001:db8:1:2::/64"],
    ["2001:db8::1", "2001:db8:0:0::/64"],
    ["::1", "0:0:0:0::/64"],
    ["something else", "unknown"],
  ])("%s counts under %s", (address, key) =>
    expect(clientIpKey(from({ "x-forwarded-for": address }))).toBe(key),
  );
});
