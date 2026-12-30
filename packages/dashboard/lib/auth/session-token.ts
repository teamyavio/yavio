import { getDb } from "@/lib/db";
import { users } from "@yavio/db/schema";
import { eq } from "drizzle-orm";
import { type JWT, type JWTDecodeParams, decode } from "next-auth/jwt";

/**
 * NextAuth's session decoding plus a look at the account: the session counts
 * only while it carries the account's current session version. NextAuth decodes
 * the cookie here for every use of it, reading the session and linking a
 * provider to the signed-in account alike.
 *
 * Anything else yields a token without a `sub`, which is nobody's session.
 * `unverified` marks the one case the caller should report as an error rather
 * than as "signed out": the account could not be looked up.
 */
export async function decodeSession(params: JWTDecodeParams): Promise<JWT | null> {
  const token = await decode(params);
  if (!token) return null;
  // Never carried over from a stored cookie: `unverified` is about this lookup.
  if (!token.sub) return {};

  try {
    const [user] = await getDb()
      .select({ sessionVersion: users.sessionVersion })
      .from(users)
      .where(eq(users.id, token.sub))
      .limit(1);
    // A session from before versions existed carries none and counts as 0.
    return user && user.sessionVersion === (token.sessionVersion ?? 0) ? token : {};
  } catch (error) {
    console.error("[auth] session lookup failed:", error);
    return { unverified: true };
  }
}
