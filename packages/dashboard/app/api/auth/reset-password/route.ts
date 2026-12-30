import { hashPassword } from "@/lib/auth/password";
import { hashResetToken } from "@/lib/auth/password-reset";
import { resetPasswordSchema } from "@/lib/auth/validation";
import { getDb } from "@/lib/db";
import { loginAttempts, users, verificationTokens } from "@yavio/db/schema";
import { ErrorCode } from "@yavio/shared/error-codes";
import { and, eq, gt, isNull } from "drizzle-orm";
import { NextResponse } from "next/server";

export async function POST(request: Request) {
  const body = await request.json();
  const parsed = resetPasswordSchema.safeParse(body);

  if (!parsed.success) {
    return NextResponse.json(
      { error: "Validation failed", code: ErrorCode.DASHBOARD.VALIDATION_FAILED },
      { status: 400 },
    );
  }

  const { token, password } = parsed.data;
  const db = getDb();
  const tokenHash = hashResetToken(token);

  const [record] = await db
    .select({ id: verificationTokens.id, userId: verificationTokens.userId })
    .from(verificationTokens)
    .where(
      and(
        eq(verificationTokens.tokenHash, tokenHash),
        eq(verificationTokens.type, "password_reset"),
        isNull(verificationTokens.usedAt),
        gt(verificationTokens.expiresAt, new Date()),
      ),
    )
    .limit(1);

  if (!record) {
    return NextResponse.json(
      { error: "Invalid or expired token", code: ErrorCode.DASHBOARD.INVALID_PASSWORD_RESET_TOKEN },
      { status: 400 },
    );
  }

  const passwordHash = await hashPassword(password);

  const done = await db.transaction(async (tx) => {
    // Claims the token: of two concurrent requests with one link, only the
    // first finds it unused. The account's other open links die with it.
    const claimed = await tx
      .update(verificationTokens)
      .set({ usedAt: new Date() })
      .where(
        and(
          eq(verificationTokens.userId, record.userId),
          eq(verificationTokens.type, "password_reset"),
          isNull(verificationTokens.usedAt),
        ),
      )
      .returning({ id: verificationTokens.id });
    if (!claimed.some((row) => row.id === record.id)) return false;

    const [user] = await tx
      .update(users)
      .set({ passwordHash, updatedAt: new Date() })
      .where(eq(users.id, record.userId))
      .returning({ email: users.email });
    // The failed logins that led here would keep the account locked, and the
    // login page would call the new password wrong.
    if (user) await tx.delete(loginAttempts).where(eq(loginAttempts.email, user.email));
    return true;
  });

  if (!done) {
    return NextResponse.json(
      { error: "Invalid or expired token", code: ErrorCode.DASHBOARD.INVALID_PASSWORD_RESET_TOKEN },
      { status: 400 },
    );
  }

  return NextResponse.json({ message: "Password reset successfully" });
}
