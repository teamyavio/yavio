import { getDb } from "@/lib/db";
import { parseIp } from "@/lib/security/client-ip";
import { loginAttempts } from "@yavio/db/schema";
import { and, eq, gt } from "drizzle-orm";

const WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const THRESHOLDS = [
  { attempts: 50, lockMinutes: 60 },
  { attempts: 25, lockMinutes: 15 },
  { attempts: 10, lockMinutes: 5 },
];
const MAX_ATTEMPTS = Math.min(...THRESHOLDS.map((t) => t.attempts));

export interface LockoutResult {
  locked: boolean;
  lockMinutes?: number;
  attempts: number;
}

export async function checkLockout(email: string): Promise<LockoutResult> {
  const db = getDb();
  const windowStart = new Date(Date.now() - WINDOW_MS);

  const rows = await db
    .select()
    .from(loginAttempts)
    .where(and(eq(loginAttempts.email, email), gt(loginAttempts.attemptedAt, windowStart)));

  const count = rows.length;

  for (const threshold of THRESHOLDS) {
    if (count >= threshold.attempts) {
      return { locked: true, lockMinutes: threshold.lockMinutes, attempts: count };
    }
  }

  return { locked: false, attempts: count };
}

export interface PasswordAttempt {
  /** Takes the attempt back: the password was right, or was never checked. */
  release(): Promise<void>;
}

/**
 * Counts one password attempt for `email` before the password is checked, so
 * attempts made at the same time are counted like consecutive ones. The caller
 * releases it unless the password turns out wrong. Null when the account is
 * locked; the attempt is then not counted.
 *
 * `address` is stored when it is an IP address and left out otherwise.
 */
export async function beginPasswordAttempt(
  email: string,
  address: string,
): Promise<PasswordAttempt | null> {
  if ((await checkLockout(email)).locked) return null;

  const db = getDb();
  const [row] = await db
    .insert(loginAttempts)
    .values({ email, ipAddress: parseIp(address) })
    .returning({ id: loginAttempts.id });
  const release = async () => {
    await db.delete(loginAttempts).where(eq(loginAttempts.id, row.id));
  };

  // Counts this attempt too.
  if ((await checkLockout(email)).attempts > MAX_ATTEMPTS) {
    await release();
    return null;
  }
  return { release };
}
