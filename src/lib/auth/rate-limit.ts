import type { BetterAuthOptions } from "better-auth";

/**
 * Better Auth rate limiting, stored in Postgres (`rate_limit` table) so every Vercel instance
 * shares one count; the default in-memory store is per instance and resets on cold start.
 * Keys are `ip|path`. Windows are seconds.
 */
export const authRateLimit = {
  enabled: true,
  storage: "database",
  window: 60,
  max: 60,
  customRules: {
    "/sign-in/email": { window: 300, max: 10 },
    "/sign-in/social": { window: 60, max: 10 },
    "/sign-up/email": { window: 3600, max: 5 },
    "/send-verification-email": { window: 600, max: 3 },
    "/request-password-reset": { window: 600, max: 3 },
    "/forget-password": { window: 600, max: 3 },
    "/reset-password": { window: 600, max: 5 },
    // Cookie-authenticated reads on every page load: not an abuse target, and skipping them keeps
    // the database store from writing a row per navigation.
    "/get-session": false,
  },
} satisfies NonNullable<BetterAuthOptions["rateLimit"]>;

/**
 * Vercel sets x-real-ip and overwrites x-forwarded-for with the client address, so both are
 * single values a client can't forge there. Better Auth skips multi-value headers (no
 * trustedProxies configured), so a spoofed chain falls through instead of being trusted.
 */
export const authIpAddress = {
  ipAddressHeaders: ["x-real-ip", "x-forwarded-for"],
} satisfies NonNullable<NonNullable<BetterAuthOptions["advanced"]>["ipAddress"]>;
