import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { db } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { sendEmail } from "@/lib/email/send";

const googleId = process.env.GOOGLE_CLIENT_ID;
const googleSecret = process.env.GOOGLE_CLIENT_SECRET;

export const auth = betterAuth({
  baseURL: process.env.BETTER_AUTH_URL,
  secret: process.env.BETTER_AUTH_SECRET,
  database: drizzleAdapter(db, { provider: "pg", schema }),
  emailAndPassword: { enabled: true, requireEmailVerification: true },
  emailVerification: {
    sendOnSignUp: true,
    autoSignInAfterVerification: true,
    sendVerificationEmail: async ({ user, url }) => {
      // Not awaited per Better Auth guidance (avoids timing side channels); failures are swallowed.
      void sendEmail({
        to: user.email,
        subject: "Verify your email for HUI",
        html: `<p>Welcome to HUI. <a href="${url}">Verify your email</a> to request your free audit.</p>`,
      }).catch(() => {});
    },
  },
  // Google is only enabled when both credentials are set.
  socialProviders: googleId && googleSecret ? { google: { clientId: googleId, clientSecret: googleSecret } } : {},
});

/** Current session user (id, email, emailVerified) or null. */
export async function getSessionUser(
  headers: Headers,
): Promise<{ id: string; email: string; emailVerified: boolean } | null> {
  const session = await auth.api.getSession({ headers });
  if (!session) return null;
  const { id, email, emailVerified } = session.user;
  return { id, email, emailVerified };
}
