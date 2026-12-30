import { hash as bcryptHash } from "@node-rs/bcrypt";
import { describe, expect, it } from "vitest";
import {
  MAX_ACTIVE_HASHES,
  MAX_WAITING_HASHES,
  PasswordBusyError,
  hashPassword,
  verifyPassword,
} from "../lib/auth/password";

describe("password hashing", () => {
  it("hashes and verifies a password", async () => {
    const hash = await hashPassword("test-password-123");
    expect(hash).not.toBe("test-password-123");
    expect(hash).toMatch(/^\$2[aby]?\$/);

    const valid = await verifyPassword("test-password-123", hash);
    expect(valid).toBe(true);
  });

  it("rejects wrong password", async () => {
    const hash = await hashPassword("correct-password");
    const valid = await verifyPassword("wrong-password", hash);
    expect(valid).toBe(false);
  });

  it("produces different hashes for same input (salted)", async () => {
    const hash1 = await hashPassword("same-password");
    const hash2 = await hashPassword("same-password");
    expect(hash1).not.toBe(hash2);
  });

  it("verifies hashes stored by earlier versions", async () => {
    const stored = "$2b$12$yMGcgFuKLsZG53HZc6FrzuZxwm2RfYqC1zkWjkUPDA1ryn/udnP32";
    expect(await verifyPassword("pässword", stored)).toBe(true);
    expect(await verifyPassword("password", stored)).toBe(false);
  });

  it("queues up to its limit, refuses beyond it, and is free again afterwards", async () => {
    const cheap = await bcryptHash("password", { cost: 4 });
    const check = () => verifyPassword("password", cheap);
    const room = MAX_ACTIVE_HASHES + MAX_WAITING_HASHES;

    const results = await Promise.allSettled(Array.from({ length: room + 3 }, check));
    const refused = results.filter((r) => r.status === "rejected");
    expect(refused).toHaveLength(3);
    expect(refused.every((r) => r.reason instanceof PasswordBusyError)).toBe(true);

    await expect(Promise.all(Array.from({ length: room }, check))).resolves.toHaveLength(room);
  });
});
