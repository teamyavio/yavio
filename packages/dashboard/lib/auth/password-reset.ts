import { createHash, randomBytes } from "node:crypto";
import { getDb } from "@/lib/db";
import { sendEmail } from "@/lib/email/send";
import { renderPasswordResetEmail } from "@/lib/email/templates/password-reset";
import { isEmailConfigured } from "@/lib/email/transport";
import { getEnv } from "@/lib/env";
import { users, verificationTokens } from "@yavio/db/schema";
import { and, eq, gt } from "drizzle-orm";

const TOKEN_TTL_MS = 60 * 60 * 1000; // 1 hour, as the email says

/**
 * Reset mails one account can be sent per hour. The route's limit is per
 * client address; this one stops many addresses from flooding one mailbox.
 */
export const MAX_RESETS_PER_HOUR = 3;

export function hashResetToken(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

/** Emails a reset link if the account exists and is under its hourly limit. */
export async function requestPasswordReset(email: string): Promise<void> {
  const db = getDb();

  const [user] = await db
    .select({ id: users.id, email: users.email, name: users.name })
    .from(users)
    .where(eq(users.email, email))
    .limit(1);
  if (!user) return;

  const recent = await db
    .select({ id: verificationTokens.id })
    .from(verificationTokens)
    .where(
      and(
        eq(verificationTokens.userId, user.id),
        eq(verificationTokens.type, "password_reset"),
        gt(verificationTokens.createdAt, new Date(Date.now() - 60 * 60 * 1000)),
      ),
    )
    .limit(MAX_RESETS_PER_HOUR);
  if (recent.length >= MAX_RESETS_PER_HOUR) return;

  const rawToken = randomBytes(32).toString("hex");
  await db.insert(verificationTokens).values({
    userId: user.id,
    tokenHash: hashResetToken(rawToken),
    type: "password_reset",
    expiresAt: new Date(Date.now() + TOKEN_TTL_MS),
  });

  const resetUrl = `${getEnv().APP_URL}/reset-password?token=${rawToken}`;

  if (!isEmailConfigured() && process.env.NODE_ENV !== "production") {
    console.log(`[auth] Password reset link for ${user.email}: ${resetUrl}`);
    return;
  }

  await sendEmail(
    user.email,
    "Reset your Yavio password",
    renderPasswordResetEmail({ name: user.name ?? "there", resetUrl }),
  );
}
