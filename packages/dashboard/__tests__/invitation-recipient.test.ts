import { describe, expect, it } from "vitest";
import { isInvitedEmail, maskEmail } from "../lib/invitation/recipient";

describe("isInvitedEmail", () => {
  it("compares addresses without regard to case and outer spaces", () => {
    expect(isInvitedEmail("Jane@Example.com ", "jane@example.com")).toBe(true);
    expect(isInvitedEmail("jane@example.com", "joe@example.com")).toBe(false);
  });
});

describe("maskEmail", () => {
  it.each([
    ["jane@example.com", "j•••@example.com"],
    ["j@example.com", "j•••@example.com"],
    ["no address", "•••"],
  ])("%s", (email, masked) => expect(maskEmail(email)).toBe(masked));
});
