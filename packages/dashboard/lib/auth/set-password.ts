import type { Database } from "@yavio/db/client";
import {
  loginAttempts,
  oauthCodes,
  oauthTokens,
  users,
  verificationTokens,
} from "@yavio/db/schema";
import { and, eq, isNull, sql } from "drizzle-orm";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * Stores a new password and ends everything the account was signed in to with
 * the old one: dashboard sessions, connected MCP clients, open reset links.
 * API keys belong to the project and stay.
 *
 * With `replaces`, only while that is still the stored hash; returns whether the
 * password was stored.
 *
 * The user row is updated first: its lock orders this against issueTokens()
 * (lib/oauth/store.ts), so a token is either revoked here or not issued.
 */
export async function setPassword(
  tx: Transaction,
  userId: string,
  passwordHash: string,
  replaces?: string,
): Promise<boolean> {
  const now = new Date();
  const [user] = await tx
    .update(users)
    .set({ passwordHash, sessionVersion: sql`${users.sessionVersion} + 1`, updatedAt: now })
    .where(
      and(
        eq(users.id, userId),
        replaces === undefined ? undefined : eq(users.passwordHash, replaces),
      ),
    )
    .returning({ email: users.email });
  if (!user) return false;

  await tx.delete(oauthCodes).where(eq(oauthCodes.userId, userId));
  await tx
    .update(oauthTokens)
    .set({ revokedAt: now })
    .where(and(eq(oauthTokens.userId, userId), isNull(oauthTokens.revokedAt)));
  await tx
    .update(verificationTokens)
    .set({ usedAt: now })
    .where(
      and(
        eq(verificationTokens.userId, userId),
        eq(verificationTokens.type, "password_reset"),
        isNull(verificationTokens.usedAt),
      ),
    );
  // Failed logins with the old password would keep the account locked, and the
  // login page would call the new password wrong.
  await tx.delete(loginAttempts).where(eq(loginAttempts.email, user.email));
  return true;
}
