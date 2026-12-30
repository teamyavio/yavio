import { authRoute } from "@/lib/auth/auth-route";
import {
  deleteExpiredSignUps,
  newConfirmBy,
  sendConfirmation,
} from "@/lib/auth/email-confirmation";
import { mailExistingAccount } from "@/lib/auth/existing-account";
import { hashPassword } from "@/lib/auth/password";
import { registerSchema } from "@/lib/auth/validation";
import { getDb } from "@/lib/db";
import { isEmailConfigured } from "@/lib/email/transport";
import { isInvitedEmail } from "@/lib/invitation/recipient";
import { hashInviteToken, isEmailedInviteToken } from "@/lib/invitation/token";
import { invitations, projects, users, workspaceMembers, workspaces } from "@yavio/db/schema";
import { ErrorCode } from "@yavio/shared/error-codes";
import { and, eq, gt, isNull } from "drizzle-orm";
import { NextResponse } from "next/server";

/** Whether the sign-up came from the invitation email sent to this address. */
async function cameFromInvitationEmail(email: string, inviteToken?: string): Promise<boolean> {
  if (!inviteToken || !isEmailedInviteToken(inviteToken)) return false;
  const [invite] = await getDb()
    .select({ email: invitations.email })
    .from(invitations)
    .where(
      and(
        eq(invitations.token, hashInviteToken(inviteToken)),
        isNull(invitations.acceptedAt),
        gt(invitations.expiresAt, new Date()),
      ),
    )
    .limit(1);
  return invite !== undefined && isInvitedEmail(invite.email, email);
}

export const POST = authRoute("register", "authLogin", async (request) => {
  const body = await request.json().catch(() => null);
  const parsed = registerSchema.safeParse(body);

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

  const { name, email, password, inviteToken } = parsed.data;
  const db = getDb();

  // A sign-up that was not confirmed in time gives its address free again.
  await deleteExpiredSignUps(db, { email });

  const invited = await cameFromInvitationEmail(email, inviteToken);
  const passwordHash = await hashPassword(password);

  const existing = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, email))
    .limit(1);
  if (existing.length > 0) {
    // Whether an address has an account is told only to whoever reads its mail.
    // Without SMTP there is no other way to tell than here.
    if (isEmailConfigured() && !invited) {
      const emailSent = await mailExistingAccount(email);
      return NextResponse.json(
        { message: "Account created", confirmEmail: true, emailSent },
        { status: 201 },
      );
    }
    return NextResponse.json(
      { error: "Email already registered", code: ErrorCode.DASHBOARD.EMAIL_ALREADY_REGISTERED },
      { status: 409 },
    );
  }

  const emailVerified = !isEmailConfigured() || invited;
  const confirmBy = emailVerified ? null : newConfirmBy();

  // Create user, default workspace, and membership in a transaction
  const account = await db.transaction(async (tx) => {
    const [user] = await tx
      .insert(users)
      .values({ email, name, passwordHash, emailVerified, confirmBy })
      .returning({ id: users.id });

    const slug = email
      .split("@")[0]
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, "-")
      .slice(0, 48);
    const workspaceName = `${name}'s Workspace`;

    const [workspace] = await tx
      .insert(workspaces)
      .values({ name: workspaceName, slug: `${slug}-${user.id.slice(0, 8)}`, ownerId: user.id })
      .returning({ id: workspaces.id });

    await tx.insert(workspaceMembers).values({
      workspaceId: workspace.id,
      userId: user.id,
      role: "owner",
    });

    await tx.insert(projects).values({
      workspaceId: workspace.id,
      name: "Default Project",
      slug: "default",
    });
    return { id: user.id, email, confirmBy };
  });

  // When the mail fails, signing in sends another one.
  const emailSent = !emailVerified && (await sendConfirmation(account)) === "sent";
  return NextResponse.json(
    { message: "Account created", confirmEmail: !emailVerified, emailSent },
    { status: 201 },
  );
});
