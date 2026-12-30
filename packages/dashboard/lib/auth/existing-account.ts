import { sendEmail } from "@/lib/email/send";
import { renderExistingAccountEmail } from "@/lib/email/templates/existing-account";
import { getEnv } from "@/lib/env";
import { rateLimitConfigs } from "@/lib/rate-limit/config";
import { RateLimiter } from "@/lib/rate-limit/rate-limiter";

const limiter = new RateLimiter(rateLimitConfigs.existingAccountMail);
limiter.start();

/**
 * Tells the owner of `email` that a sign-up found their account. False only
 * when the mail could not be sent, as for a new account's confirmation mail; an
 * address that was just sent some gets no more for a while.
 */
export async function mailExistingAccount(email: string): Promise<boolean> {
  if (!limiter.consume(email).allowed) return true;
  const { APP_URL } = getEnv();
  return sendEmail(
    email,
    "You already have a Yavio account",
    renderExistingAccountEmail({
      loginUrl: `${APP_URL}/login`,
      resetUrl: `${APP_URL}/forgot-password`,
    }),
  );
}
