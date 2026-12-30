import { createHash, randomBytes } from "node:crypto";
import { getDb } from "@/lib/db";
import { sendEmail } from "@/lib/email/send";
import { renderVerificationEmail } from "@/lib/email/templates/verification";
import { isEmailConfigured } from "@/lib/email/transport";
import { getEnv } from "@/lib/env";
import type { Database } from "@yavio/db/client";
import { users, verificationTokens, workspaces } from "@yavio/db/schema";
import { and, eq, gt, inArray, isNull, lt, sql } from "drizzle-orm";

/**
 * Confirming the email address of a password sign-up
 * (.specs/dashboard/architecture.md §7.2.1). Without SMTP there is nothing to
 * confirm with, and accounts are active at once (§7.11.1).
 *
 * `users.confirm_by` is set only while a sign-up waits. Such an account has
 * never been logged in to, and whatever activates it clears the column. A
 * release from before the column knows neither rule, so an account used under
 * one is recognised by its session (session-token.ts) or by its traces (UNUSED).
 */

/** How long a sign-up can be confirmed, as the email says. */
const CONFIRM_WITHIN_MS = 24 * 60 * 60 * 1000;

/** Confirmation mails one address gets for its open sign-ups. */
export const MAX_CONFIRMATION_MAILS = 5;

interface SignUp {
  id: string;
  email: string;
  confirmBy: Date | null;
}

export function newConfirmBy(): Date {
  return new Date(Date.now() + CONFIRM_WITHIN_MS);
}

/** What `users` gets once the address is confirmed, or need not be. */
export const ACTIVE = { confirmBy: null } as const;

export type Activation =
  | "active"
  | "unconfirmed" // a link was sent, now or before
  | "unconfirmed_unsent" // no link could be sent
  | "unconfirmed_expired";

/**
 * Whether an account whose password was just checked may log in. One that still
 * waits is sent another link; without SMTP it is activated.
 */
export async function activateOrRemind(account: SignUp): Promise<Activation> {
  if (!account.confirmBy) return "active";
  if (!isEmailConfigured()) {
    const activated = await getDb()
      .update(users)
      .set(ACTIVE)
      .where(eq(users.id, account.id))
      .returning({ id: users.id });
    return activated.length > 0 ? "active" : "unconfirmed_expired";
  }
  if (account.confirmBy <= new Date()) return "unconfirmed_expired";
  return (await sendConfirmation(account)) === "failed" ? "unconfirmed_unsent" : "unconfirmed";
}

/** Emails a confirmation link; "limit" when the address has been sent enough of them. */
export async function sendConfirmation(account: SignUp): Promise<"sent" | "limit" | "failed"> {
  if (!account.confirmBy) return "failed";
  const db = getDb();
  const sent = await db
    .select({ id: verificationTokens.id })
    .from(verificationTokens)
    .innerJoin(users, eq(verificationTokens.userId, users.id))
    .where(
      and(
        sql`lower(${users.email}) = lower(${account.email})`,
        eq(verificationTokens.type, "email_verification"),
      ),
    )
    .limit(MAX_CONFIRMATION_MAILS);
  if (sent.length >= MAX_CONFIRMATION_MAILS) return "limit";

  const token = randomBytes(32).toString("hex");
  const tokenHash = hashToken(token);
  await db.insert(verificationTokens).values({
    userId: account.id,
    tokenHash,
    type: "email_verification",
    expiresAt: account.confirmBy,
  });
  const delivered = await sendEmail(
    account.email,
    "Confirm your email for Yavio",
    renderVerificationEmail({ verifyUrl: `${getEnv().APP_URL}/verify-email?token=${token}` }),
  );
  // A mail nobody got does not count.
  if (delivered) return "sent";
  await db.delete(verificationTokens).where(eq(verificationTokens.tokenHash, tokenHash));
  return "failed";
}

const validLink = (token: string) =>
  and(
    eq(verificationTokens.tokenHash, hashToken(token)),
    eq(verificationTokens.type, "email_verification"),
    isNull(verificationTokens.usedAt),
    gt(verificationTokens.expiresAt, new Date()),
  );

/** The sign-up a confirmation link belongs to; null when the link is not valid. */
export async function findSignUp(
  token: string,
): Promise<{ email: string; passwordHash: string | null } | null> {
  const [signUp] = await getDb()
    .select({ email: users.email, passwordHash: users.passwordHash })
    .from(verificationTokens)
    .innerJoin(users, eq(verificationTokens.userId, users.id))
    .where(validLink(token))
    .limit(1);
  return signUp ?? null;
}

/** Uses up a link and activates its account; false when the link is not valid. */
export async function confirmEmail(token: string): Promise<boolean> {
  return getDb().transaction(async (tx) => {
    // The user row first, the order deleteExpiredSignUps() locks in.
    const [link] = await tx
      .select({ userId: verificationTokens.userId })
      .from(verificationTokens)
      .where(validLink(token));
    if (!link) return false;
    await tx.select({ id: users.id }).from(users).where(eq(users.id, link.userId)).for("update");

    const [used] = await tx
      .update(verificationTokens)
      .set({ usedAt: new Date() })
      .where(validLink(token))
      .returning({ userId: verificationTokens.userId });
    if (!used) return false;
    await tx
      .update(users)
      .set({ ...ACTIVE, emailVerified: true, updatedAt: new Date() })
      .where(eq(users.id, used.userId));
    return true;
  });
}

/**
 * True for an account that is still exactly what the sign-up created: one
 * workspace with one project, and nothing else that refers to it.
 */
const UNUSED = sql`(
  ${users.emailVerified} IS NOT TRUE
  AND ${users.sessionVersion} = 0
  AND NOT EXISTS (SELECT 1 FROM oauth_accounts t WHERE t.user_id = ${users.id})
  AND NOT EXISTS (SELECT 1 FROM oauth_codes t WHERE t.user_id = ${users.id})
  AND NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.user_id = ${users.id})
  AND NOT EXISTS (SELECT 1 FROM invitations t WHERE t.invited_by = ${users.id})
  AND (SELECT count(*) FROM workspace_members t WHERE t.user_id = ${users.id}) <= 1
  AND (SELECT count(*) FROM workspaces w WHERE w.owner_id = ${users.id}) <= 1
  AND NOT EXISTS (
    SELECT 1 FROM workspaces w
    WHERE w.owner_id = ${users.id} AND (
      EXISTS (SELECT 1 FROM api_keys t WHERE t.workspace_id = w.id)
      OR EXISTS (SELECT 1 FROM invitations t WHERE t.workspace_id = w.id)
      OR EXISTS (SELECT 1 FROM workspace_members t WHERE t.workspace_id = w.id AND t.user_id <> ${users.id})
      OR (SELECT count(*) FROM projects t WHERE t.workspace_id = w.id) <> 1
    )
  )
)`;

/**
 * Deletes unused sign-ups that were not confirmed in time, up to 1000 or the
 * one with this address; returns how many. They never had analytics data, so
 * nothing is queued for erasure.
 */
export async function deleteExpiredSignUps(
  db: Database,
  { now = new Date(), email }: { now?: Date; email?: string } = {},
): Promise<number> {
  return db.transaction(async (tx) => {
    // Locked, so that activating one and deleting it exclude each other.
    const expired = await tx
      .select({ id: users.id })
      .from(users)
      .where(
        and(
          lt(users.confirmBy, now),
          email === undefined ? undefined : eq(users.email, email),
          UNUSED,
        ),
      )
      .limit(1000)
      .for("update");
    if (expired.length === 0) return 0;
    const ids = expired.map((row) => row.id);
    await tx.delete(workspaces).where(inArray(workspaces.ownerId, ids));
    await tx.delete(users).where(inArray(users.id, ids));
    return ids.length;
  });
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
