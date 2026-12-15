import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { db } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { sendEmail } from "@/lib/email/send";
import { sendThrottledAuthEmail } from "./email-throttle";
import { isGoogleConfigured } from "./google";
import { authIpAddress, authRateLimit } from "./rate-limit";

export const auth = betterAuth({
  baseURL: process.env.BETTER_AUTH_URL,
  secret: process.env.BETTER_AUTH_SECRET,
  database: drizzleAdapter(db, { provider: "pg", schema }),
  emailAndPassword: { enabled: true, requireEmailVerification: true },
  emailVerification: {
    sendOnSignUp: true,
    autoSignInAfterVerification: true,
    sendVerificationEmail: async ({ user, url }) => {
      // Awaited: on serverless a floating promise can be cut off when the response returns, and
      // after() is not guaranteed available in Better Auth's callback context. Capped per address
      // (1 per 5 minutes, 5 per day) in the database; over the cap the send is skipped silently.
      // Failures are logged (name only, no secrets) and do not break signup.
      await sendThrottledAuthEmail({ db, send: sendEmail, now: () => new Date() }, "verify", {
        to: user.email,
        subject: "Verify your email for HUI",
        html: `<p>Welcome to HUI. <a href="${url}">Verify your email</a> to request your free audit.</p>`,
      });
    },
  },
  rateLimit: authRateLimit,
  advanced: { ipAddress: authIpAddress },
  // Google is only enabled when both credentials are set.
  socialProviders: isGoogleConfigured()
    ? { google: { clientId: process.env.GOOGLE_CLIENT_ID!, clientSecret: process.env.GOOGLE_CLIENT_SECRET! } }
    : {},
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
