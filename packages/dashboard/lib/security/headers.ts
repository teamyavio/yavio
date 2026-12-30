export const securityHeaders: Record<string, string> = {
  "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

/**
 * The Content-Security-Policy of one response. Only scripts carrying `nonce`
 * run, and what those load. Next.js reads the nonce from the request's own
 * Content-Security-Policy header, which proxy.ts sets, and puts it on its
 * scripts; that takes pages rendered per request (app/layout.tsx).
 *
 * Styles stay 'unsafe-inline': the chart and dialog libraries set them from
 * scripts, without a nonce.
 */
export function contentSecurityPolicy(nonce: string, pathname: string): string {
  const directives = [
    "default-src 'self'",
    // `next dev` evaluates code for its error overlay.
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${
      process.env.NODE_ENV === "development" ? " 'unsafe-eval'" : ""
    }`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ];
  // The consent form's answer is a redirect to the MCP client, and browsers
  // apply form-action to redirects too. Where that may lead is checked by
  // validateAuthorizeRequest().
  if (pathname !== "/oauth/authorize") directives.push("form-action 'self'");
  return directives.join("; ");
}
