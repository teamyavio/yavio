import { type RateLimitGroup, rateLimitConfigs } from "@/lib/rate-limit/config";
import { withRateLimit } from "@/lib/rate-limit/middleware";
import { ErrorCode } from "@yavio/shared/error-codes";
import { NextResponse } from "next/server";
import { PasswordBusyError } from "./password";

/**
 * An /api/auth route of ours: limited per client address
 * (.specs/dashboard/architecture.md §7.9.10), and answering 503 when it cannot
 * check or set a password right now. `name` gives the route its own allowance.
 */
export function authRoute<Context extends unknown[]>(
  name: string,
  group: RateLimitGroup,
  handler: (request: Request, ...context: Context) => Promise<Response>,
) {
  return withRateLimit({ name, config: rateLimitConfigs[group], keyFrom: "ip" })(
    async (request: Request, ...context: Context) => {
      try {
        return await handler(request, ...context);
      } catch (error) {
        if (!(error instanceof PasswordBusyError)) throw error;
        return NextResponse.json(
          {
            error: "The server is busy. Please try again in a few seconds.",
            code: ErrorCode.DASHBOARD.AUTH_BUSY,
          },
          { status: 503, headers: { "Retry-After": "5" } },
        );
      }
    },
  );
}
