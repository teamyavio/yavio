import { authRoute } from "@/lib/auth/auth-route";
import { confirmPassword, tooManyAttempts } from "@/lib/auth/confirm-password";
import { confirmEmail, findSignUp } from "@/lib/auth/email-confirmation";
import { verifyEmailSchema } from "@/lib/auth/validation";
import { ErrorCode } from "@yavio/shared/error-codes";
import { NextResponse } from "next/server";

function invalidLink() {
  return NextResponse.json(
    {
      error: "Invalid or expired token",
      code: ErrorCode.DASHBOARD.INVALID_EMAIL_VERIFICATION_TOKEN,
    },
    { status: 400 },
  );
}

/**
 * Needs the link and the password chosen at sign-up: the link alone would let
 * the owner of an address activate an account somebody else created with it.
 */
export const POST = authRoute("verify-email", "authOther", async (request) => {
  const parsed = verifyEmailSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Token and password required", code: ErrorCode.DASHBOARD.VALIDATION_FAILED },
      { status: 400 },
    );
  }
  const { token, password } = parsed.data;

  const signUp = await findSignUp(token);
  if (!signUp?.passwordHash) return invalidLink();

  const confirmed = await confirmPassword(
    request,
    { email: signUp.email, passwordHash: signUp.passwordHash },
    password,
  );
  if (confirmed === "locked") return tooManyAttempts();
  if (confirmed === "wrong") {
    return NextResponse.json(
      {
        error: "This isn't the password chosen at sign-up.",
        code: ErrorCode.DASHBOARD.INVALID_PASSWORD,
      },
      { status: 400 },
    );
  }

  if (!(await confirmEmail(token))) return invalidLink();
  // For the page to sign in with.
  return NextResponse.json({ message: "Email verified successfully", email: signUp.email });
});
