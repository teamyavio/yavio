import { requestPasswordReset } from "@/lib/auth/password-reset";
import { forgotPasswordSchema } from "@/lib/auth/validation";
import { isEmailConfigured } from "@/lib/email/transport";
import { rateLimitConfigs } from "@/lib/rate-limit/config";
import { RateLimiter } from "@/lib/rate-limit/rate-limiter";
import { clientIp } from "@/lib/security/client-ip";
import { ErrorCode } from "@yavio/shared/error-codes";
import { NextResponse, after } from "next/server";

const limiter = new RateLimiter(rateLimitConfigs.authLogin);
limiter.start();

export async function POST(request: Request) {
  const limit = limiter.consume(clientIp(request));
  if (!limit.allowed) {
    return NextResponse.json(
      {
        error: "Too many requests. Please wait a minute and try again.",
        code: ErrorCode.DASHBOARD.AUTH_ROUTE_RATE_LIMITED,
      },
      {
        status: 429,
        headers: { "Retry-After": String(Math.ceil(limit.retryAfterMs / 1000)) },
      },
    );
  }

  const body = await request.json().catch(() => null);
  const parsed = forgotPasswordSchema.safeParse(body);

  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid email", code: ErrorCode.DASHBOARD.VALIDATION_FAILED },
      { status: 400 },
    );
  }

  // Says nothing about the account, so it is safe to report. Outside
  // production the link is logged instead (requestPasswordReset).
  if (!isEmailConfigured() && process.env.NODE_ENV === "production") {
    return NextResponse.json(
      {
        error: "Email isn't configured on this server, so no reset link can be sent.",
        code: ErrorCode.DASHBOARD.EMAIL_NOT_CONFIGURED,
      },
      { status: 503 },
    );
  }

  // The lookup and the send run after the response: neither the body nor the
  // response time tells the caller whether the account exists. A failed send
  // is logged by sendEmail and cannot be reported here for the same reason.
  const { email } = parsed.data;
  after(async () => {
    try {
      await requestPasswordReset(email);
    } catch (error) {
      console.error("[auth] password reset request failed:", error);
    }
  });

  return NextResponse.json({ message: "If an account exists, a reset link was sent." });
}
