import { getDb } from "@/lib/db";
import { rateLimitConfigs } from "@/lib/rate-limit/config";
import { RateLimiter } from "@/lib/rate-limit/rate-limiter";
import { clientIp, clientIpKey } from "@/lib/security/client-ip";
import { projects, users, workspaceMembers, workspaces } from "@yavio/db/schema";
import { eq } from "drizzle-orm";
import { CredentialsSignin, type NextAuthConfig } from "next-auth";
import Credentials from "next-auth/providers/credentials";
import GitHub from "next-auth/providers/github";
import Google from "next-auth/providers/google";
import { beginPasswordAttempt } from "./account-lockout";
import { YavioAdapter } from "./adapter";
import { type Activation, activateOrRemind } from "./email-confirmation";
import { NO_ACCOUNT_HASH, PasswordBusyError, verifyPassword } from "./password";
import { decodeSession } from "./session-token";
import { loginSchema } from "./validation";

const loginLimiter = new RateLimiter(rateLimitConfigs.authLogin);
loginLimiter.start();

/** A login refused for a reason the login form tells the user, by the code. */
class LoginRefused extends CredentialsSignin {
  constructor(readonly code: "rate_limited" | "busy" | Exclude<Activation, "active">) {
    super();
  }
}

function getLazyAdapter() {
  let adapter: ReturnType<typeof YavioAdapter> | null = null;
  return new Proxy({} as ReturnType<typeof YavioAdapter>, {
    get(_target, prop) {
      if (!adapter) {
        adapter = YavioAdapter(getDb());
      }
      return (adapter as Record<string | symbol, unknown>)[prop];
    },
  });
}

export const authConfig: NextAuthConfig = {
  trustHost: true,
  secret: process.env.NEXTAUTH_SECRET,
  adapter: getLazyAdapter(),
  session: { strategy: "jwt" },
  jwt: { decode: decodeSession },
  pages: {
    signIn: "/login",
    error: "/login",
  },
  providers: [
    ...(process.env.GITHUB_CLIENT_ID
      ? [
          GitHub({
            clientId: process.env.GITHUB_CLIENT_ID,
            clientSecret: (() => {
              const secret = process.env.GITHUB_CLIENT_SECRET;
              if (!secret)
                throw new Error(
                  "GITHUB_CLIENT_SECRET must be set when GITHUB_CLIENT_ID is configured",
                );
              return secret;
            })(),
          }),
        ]
      : []),
    ...(process.env.GOOGLE_CLIENT_ID
      ? [
          Google({
            clientId: process.env.GOOGLE_CLIENT_ID,
            clientSecret: (() => {
              const secret = process.env.GOOGLE_CLIENT_SECRET;
              if (!secret)
                throw new Error(
                  "GOOGLE_CLIENT_SECRET must be set when GOOGLE_CLIENT_ID is configured",
                );
              return secret;
            })(),
          }),
        ]
      : []),
    Credentials({
      name: "credentials",
      credentials: {
        email: { label: "Email", type: "email" },
        password: { label: "Password", type: "password" },
      },
      async authorize(credentials, request) {
        const parsed = loginSchema.safeParse(credentials);
        if (!parsed.success) return null;
        const { email, password } = parsed.data;

        if (!loginLimiter.consume(clientIpKey(request)).allowed) {
          throw new LoginRefused("rate_limited");
        }

        const attempt = await beginPasswordAttempt(email, clientIp(request));
        if (!attempt) return null;

        const db = getDb();
        const rows = await db.select().from(users).where(eq(users.email, email)).limit(1);
        const user = rows[0];
        const hash = user?.passwordHash;

        try {
          // Checked without an account too, so that the answer takes as long.
          const matches = await verifyPassword(password, hash ?? NO_ACCOUNT_HASH);
          if (!hash || !matches) return null;
        } catch (error) {
          if (!(error instanceof PasswordBusyError)) throw error;
          await attempt.release();
          throw new LoginRefused("busy");
        }
        await attempt.release();

        const activation = await activateOrRemind(user);
        if (activation !== "active") throw new LoginRefused(activation);

        return {
          id: user.id,
          email: user.email,
          name: user.name,
          image: user.avatarUrl,
          // Read together with the hash the password was checked against.
          sessionVersion: user.sessionVersion,
        };
      },
    }),
  ],
  events: {
    async createUser({ user }) {
      // On first OAuth login, create default workspace
      if (user.id && user.email) {
        const db = getDb();
        const slug = user.email
          .split("@")[0]
          .toLowerCase()
          .replace(/[^a-z0-9-]/g, "-")
          .slice(0, 40);
        const workspaceName = `${user.name ?? "My"}'s Workspace`;

        try {
          const [ws] = await db
            .insert(workspaces)
            .values({
              name: workspaceName,
              slug: `${slug}-${user.id.slice(0, 8)}`,
              ownerId: user.id,
            })
            .returning({ id: workspaces.id });

          await db.insert(workspaceMembers).values({
            workspaceId: ws.id,
            userId: user.id,
            role: "owner",
          });

          await db.insert(projects).values({
            workspaceId: ws.id,
            name: "Default Project",
            slug: "default",
          });
        } catch {
          console.error("Failed to create default workspace for OAuth user");
        }
      }
    },
  },
  callbacks: {
    async jwt({ token, user }) {
      if (user) {
        token.sub = user.id;
        token.sessionVersion = "sessionVersion" in user ? user.sessionVersion : 0;
      }
      return token;
    },
    async session({ session, token }) {
      if (token.unverified) return { ...session, unverified: true };
      if (token.sub) {
        session.user.id = token.sub;
        return { ...session, sessionVersion: token.sessionVersion ?? 0 };
      }
      return session;
    },
  },
};
