import { changePasswordSchema, updateProfileSchema } from "@/lib/account/validation";
import { authRoute } from "@/lib/auth/auth-route";
import { confirmPassword, tooManyAttempts } from "@/lib/auth/confirm-password";
import { getServerSession } from "@/lib/auth/get-session";
import { hashPassword } from "@/lib/auth/password";
import { setPassword } from "@/lib/auth/set-password";
import { getDb } from "@/lib/db";
import { kickErasure } from "@/lib/erasure";
import { deleteAccountWithErasure } from "@/lib/erasure/requests";
import { users, workspaces } from "@yavio/db/schema";
import { ErrorCode } from "@yavio/shared/error-codes";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";

function wrongCurrentPassword() {
  return NextResponse.json(
    { error: "Current password is incorrect", code: ErrorCode.DASHBOARD.INVALID_PASSWORD },
    { status: 400 },
  );
}

export const PATCH = authRoute("account-update", "authOther", async (request) => {
  const session = await getServerSession();
  if (!session) {
    return NextResponse.json(
      { error: "Unauthorized", code: ErrorCode.DASHBOARD.SESSION_EXPIRED },
      { status: 401 },
    );
  }

  const body = await request.json();
  const db = getDb();

  // Password change
  if (body.currentPassword || body.newPassword) {
    const parsed = changePasswordSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "Validation failed",
          code: ErrorCode.DASHBOARD.VALIDATION_FAILED,
          details: parsed.error.flatten(),
        },
        { status: 400 },
      );
    }

    const [user] = await db
      .select({ passwordHash: users.passwordHash, email: users.email })
      .from(users)
      .where(eq(users.id, session.userId))
      .limit(1);

    if (!user?.passwordHash) {
      return NextResponse.json(
        {
          error: "Cannot change password for OAuth accounts",
          code: ErrorCode.DASHBOARD.INVALID_PASSWORD,
        },
        { status: 400 },
      );
    }

    const confirmed = await confirmPassword(
      request,
      { email: user.email, passwordHash: user.passwordHash },
      parsed.data.currentPassword,
    );
    if (confirmed === "locked") return tooManyAttempts();
    if (confirmed === "wrong") return wrongCurrentPassword();

    const newHash = await hashPassword(parsed.data.newPassword);
    // Ends every session, this one included; the settings page signs in again.
    // Not if the password became another one since it was confirmed above.
    const confirmedHash = user.passwordHash;
    const stored = await db.transaction((tx) =>
      setPassword(tx, session.userId, newHash, confirmedHash),
    );
    if (!stored) return wrongCurrentPassword();

    return NextResponse.json({ message: "Password updated" });
  }

  // Profile update (name)
  const parsed = updateProfileSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: "Validation failed",
        code: ErrorCode.DASHBOARD.VALIDATION_FAILED,
        details: parsed.error.flatten(),
      },
      { status: 400 },
    );
  }

  const [updated] = await db
    .update(users)
    .set({ name: parsed.data.name, updatedAt: new Date() })
    .where(eq(users.id, session.userId))
    .returning({
      id: users.id,
      name: users.name,
      email: users.email,
    });

  return NextResponse.json({ user: updated });
});

export const DELETE = authRoute("account-delete", "authOther", async (request) => {
  const session = await getServerSession();
  if (!session) {
    return NextResponse.json(
      { error: "Unauthorized", code: ErrorCode.DASHBOARD.SESSION_EXPIRED },
      { status: 401 },
    );
  }

  const body = await request.json();
  const password = body.password as string | undefined;
  const confirmEmail = body.confirmEmail as string | undefined;

  const db = getDb();

  // Verify identity
  const [user] = await db
    .select({ passwordHash: users.passwordHash, email: users.email })
    .from(users)
    .where(eq(users.id, session.userId))
    .limit(1);

  if (!user) {
    return NextResponse.json(
      { error: "User not found", code: ErrorCode.DASHBOARD.INVALID_PASSWORD },
      { status: 400 },
    );
  }

  if (user.passwordHash) {
    // Password-based account: require password confirmation
    if (!password) {
      return NextResponse.json(
        {
          error: "Password confirmation required",
          code: ErrorCode.DASHBOARD.ACCOUNT_DELETION_REQUIRES_PASSWORD,
        },
        { status: 400 },
      );
    }

    const confirmed = await confirmPassword(
      request,
      { email: user.email, passwordHash: user.passwordHash },
      password,
    );
    if (confirmed === "locked") return tooManyAttempts();
    if (confirmed === "wrong") {
      return NextResponse.json(
        { error: "Invalid password", code: ErrorCode.DASHBOARD.INVALID_PASSWORD },
        { status: 400 },
      );
    }
  } else {
    // OAuth account: require email confirmation
    if (!confirmEmail || confirmEmail !== user.email) {
      return NextResponse.json(
        {
          error: "Please enter your email address to confirm deletion",
          code: ErrorCode.DASHBOARD.ACCOUNT_DELETION_REQUIRES_PASSWORD,
        },
        { status: 400 },
      );
    }
  }

  // Deletes the user (cascading sessions, memberships, oauth accounts), their
  // owned workspaces and the invitations they sent, and queues the erasure of
  // each owned workspace's ClickHouse data — in one transaction; the erasure
  // worker retries until done.
  await deleteAccountWithErasure(db, session.userId);
  kickErasure();

  return NextResponse.json({ message: "Account deleted" });
});
