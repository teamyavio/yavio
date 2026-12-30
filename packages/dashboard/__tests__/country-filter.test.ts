import { countryOptions } from "@/components/analytics/country-filter";
import { describe, expect, it } from "vitest";

describe("countryOptions (#47)", () => {
  it("keeps the order of the available countries", () => {
    expect(countryOptions(["US", "DE", "unknown"], [])).toEqual(["US", "DE", "unknown"]);
  });

  it("offers nothing when no call has a country", () => {
    expect(countryOptions(undefined, [])).toEqual([]);
    expect(countryOptions([], [])).toEqual([]);
    expect(countryOptions(["unknown"], [])).toEqual([]);
  });

  it("keeps a selection the range no longer has, so it can be undone", () => {
    expect(countryOptions(["US"], ["DE", "US"])).toEqual(["US", "DE"]);
    expect(countryOptions([], ["DE"])).toEqual(["DE"]);
    expect(countryOptions(["US", "unknown"], ["DE"])).toEqual(["US", "DE", "unknown"]);
    expect(countryOptions(["unknown"], ["unknown"])).toEqual(["unknown"]);
  });
});
