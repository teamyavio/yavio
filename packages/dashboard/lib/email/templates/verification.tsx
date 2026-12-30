import { escapeHtml } from "../escape-html";

interface VerificationEmailProps {
  verifyUrl: string;
}

/** Goes to an address nobody has confirmed yet, so it repeats nothing from the sign-up form. */
export function renderVerificationEmail({ verifyUrl }: VerificationEmailProps): string {
  return `
    <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
      <h1 style="color: #0a0a0a;">Confirm your email</h1>
      <p>Someone signed up for Yavio with this email address. If that was you, confirm it to activate your account:</p>
      <a href="${escapeHtml(verifyUrl)}" style="display: inline-block; background: #0a0a0a; color: white; padding: 12px 24px; border-radius: 6px; text-decoration: none; margin: 16px 0;">
        Confirm email
      </a>
      <p style="color: #737373; font-size: 14px;">The link works for 24 hours after the sign-up.</p>
      <p style="color: #737373; font-size: 14px;">If it wasn't you, ignore this email. The account is then deleted.</p>
    </div>
  `;
}
