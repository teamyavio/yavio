import { clientIp } from "@/lib/security/client-ip";
import { ErrorCode } from "@yavio/shared/error-codes";
import { NextResponse } from "next/server";
import { beginPasswordAttempt } from "./account-lockout";
import { verifyPassword } from "./password";

/** The account's password, checked under the same attempt limit as a login. */
export async function confirmPassword(
  request: Request,
  user: { email: string; passwordHash: string },
  password: string,
): Promise<"ok" | "wrong" | "locked"> {
  const attempt = await beginPasswordAttempt(user.email, clientIp(request));
  if (!attempt) return "locked";
  let valid: boolean;
  try {
    valid = await verifyPassword(password, user.passwordHash);
  } catch (error) {
    await attempt.release();
    throw error;
  }
  if (!valid) return "wrong";
  await attempt.release();
  return "ok";
}

export function tooManyAttempts() {
  return NextResponse.json(
    {
      error: "Too many wrong passwords. Please try again in 15 minutes.",
      code: ErrorCode.DASHBOARD.ACCOUNT_LOCKED_BRUTE_FORCE,
    },
    { status: 429, headers: { "Retry-After": "900" } },
  );
}
