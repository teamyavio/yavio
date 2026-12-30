/** Whether `email` is the invited address; letter case does not matter. */
export function isInvitedEmail(invited: string, email: string): boolean {
  return invited.trim().toLowerCase() === email.trim().toLowerCase();
}

/** "jane@example.com" as "j•••@example.com": enough to recognise one's own. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  return at < 1 ? "•••" : `${email[0]}•••${email.slice(at)}`;
}
