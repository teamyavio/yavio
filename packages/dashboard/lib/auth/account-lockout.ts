import { getDb } from "@/lib/db";
import { networkOf, parseIp } from "@/lib/security/client-ip";
import { loginAttempts } from "@yavio/db/schema";
import { and, eq, gt } from "drizzle-orm";

const WINDOW_MS = 15 * 60 * 1000; // 15 minutes

/**
 * Failed passwords per window after which an account takes no more: from one
 * network (an IPv4 address or an IPv6 /64), and from all of them together. The
 * second is higher, so that one visitor's failures do not lock out the others.
 */
export const MAX_ATTEMPTS_PER_NETWORK = 10;
export const MAX_ATTEMPTS = 50;

/** How many failed passwords the window holds for `email`. */
export async function countAttempts(
  email: string,
  address: string,
): Promise<{ fromNetwork: number; total: number }> {
  const rows = await getDb()
    .select({ ipAddress: loginAttempts.ipAddress })
    .from(loginAttempts)
    .where(
      and(
        eq(loginAttempts.email, email),
        gt(loginAttempts.attemptedAt, new Date(Date.now() - WINDOW_MS)),
      ),
    );
  const network = networkOf(address);
  return {
    fromNetwork: rows.filter((row) => networkOf(row.ipAddress ?? "") === network).length,
    total: rows.length,
  };
}

export interface PasswordAttempt {
  /** Takes the attempt back: the password was right, or was never checked. */
  release(): Promise<void>;
}

/**
 * Counts one password attempt for `email` before the password is checked, so
 * attempts made at the same time are counted like consecutive ones. The caller
 * releases it unless the password turns out wrong. Null when the account takes
 * no more attempts from this address; the attempt is then not counted.
 *
 * `address` is stored when it is an IP address and left out otherwise.
 */
export async function beginPasswordAttempt(
  email: string,
  address: string,
): Promise<PasswordAttempt | null> {
  const before = await countAttempts(email, address);
  if (before.fromNetwork >= MAX_ATTEMPTS_PER_NETWORK || before.total >= MAX_ATTEMPTS) return null;

  const db = getDb();
  const [row] = await db
    .insert(loginAttempts)
    .values({ email, ipAddress: parseIp(address) })
    .returning({ id: loginAttempts.id });
  const release = async () => {
    await db.delete(loginAttempts).where(eq(loginAttempts.id, row.id));
  };

  // Counts this attempt too.
  const now = await countAttempts(email, address);
  if (now.fromNetwork > MAX_ATTEMPTS_PER_NETWORK || now.total > MAX_ATTEMPTS) {
    await release();
    return null;
  }
  return { release };
}
