import { auth } from "@/lib/auth";

export interface AppSession {
  userId: string;
  email: string;
  name: string | null;
  /** The account's session version this session was signed in under. */
  sessionVersion: number;
}

export async function getServerSession(): Promise<AppSession | null> {
  const session = await auth();
  if (session && "unverified" in session) throw new Error("The session could not be verified");
  if (!session?.user?.id || !session.user.email) return null;

  return {
    userId: session.user.id,
    email: session.user.email,
    name: session.user.name ?? null,
    sessionVersion: "sessionVersion" in session ? Number(session.sessionVersion) : 0,
  };
}
