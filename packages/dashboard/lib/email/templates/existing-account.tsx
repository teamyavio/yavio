import { escapeHtml } from "../escape-html";

interface ExistingAccountEmailProps {
  loginUrl: string;
  resetUrl: string;
}

/** Answers a sign-up with an address that already has an account; repeats nothing from the form. */
export function renderExistingAccountEmail({
  loginUrl,
  resetUrl,
}: ExistingAccountEmailProps): string {
  return `
    <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
      <h1 style="color: #0a0a0a;">You already have an account</h1>
      <p>Someone tried to sign up for Yavio with this email address, but it already has an account. If that was you, sign in:</p>
      <a href="${escapeHtml(loginUrl)}" style="display: inline-block; background: #0a0a0a; color: white; padding: 12px 24px; border-radius: 6px; text-decoration: none; margin: 16px 0;">
        Sign in
      </a>
      <p>You don't know the password? <a href="${escapeHtml(resetUrl)}">Set a new one</a>.</p>
      <p style="color: #737373; font-size: 14px;">If it wasn't you, ignore this email. Nothing has changed.</p>
    </div>
  `;
}
