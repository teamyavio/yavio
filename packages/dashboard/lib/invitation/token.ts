import crypto from "node:crypto";

/** Hex characters of the token itself; an emailed link carries a signature behind it. */
const TOKEN_LENGTH = 64;

/**
 * Generate a random invite token and its SHA-256 hash.
 * The raw token is sent to the invitee; the hash is stored in the database.
 */
export function generateInviteToken(): { raw: string; hash: string } {
  const raw = crypto.randomBytes(TOKEN_LENGTH / 2).toString("hex");
  return { raw, hash: hashInviteToken(raw) };
}

/**
 * Hash an invite token, emailed or not, for database lookup.
 */
export function hashInviteToken(token: string): string {
  return crypto.createHash("sha256").update(token.slice(0, TOKEN_LENGTH)).digest("hex");
}

/**
 * The token as it goes into the invitation email. Whoever has it received that
 * email, so signing up with it confirms the invited address. A link an admin
 * shares by hand carries the bare token, which invites and confirms nothing.
 */
export function emailedInviteToken(raw: string): string {
  return raw + signature(raw);
}

export function isEmailedInviteToken(token: string): boolean {
  const expected = Buffer.from(signature(token.slice(0, TOKEN_LENGTH)));
  const actual = Buffer.from(token.slice(TOKEN_LENGTH));
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function signature(raw: string): string {
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) throw new Error("NEXTAUTH_SECRET is not set");
  return crypto.createHmac("sha256", secret).update(`emailed-invite:${raw}`).digest("hex");
}
