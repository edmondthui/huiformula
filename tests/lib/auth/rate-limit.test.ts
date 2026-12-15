import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { beforeAll, describe, expect, it } from "vitest";
import { createTestDb } from "../../helpers/db";
import type { Db } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { authIpAddress, authRateLimit } from "@/lib/auth/rate-limit";

let db: Db;
let auth: { handler: (req: Request) => Promise<Response> };

beforeAll(async () => {
  db = await createTestDb();
  auth = betterAuth({
    baseURL: "https://hui.test",
    secret: "x".repeat(32),
    database: drizzleAdapter(db, { provider: "pg", schema }),
    emailAndPassword: { enabled: true },
    rateLimit: authRateLimit,
    advanced: { ipAddress: authIpAddress },
  });
});

const signIn = (ip: string) =>
  auth.handler(
    new Request("https://hui.test/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://hui.test", "x-real-ip": ip },
      body: JSON.stringify({ email: "nobody@example.com", password: "wrong-password-123" }),
    }),
  );

describe("Better Auth rate limiting", () => {
  it("is enabled in every environment with database storage and tight auth rules", () => {
    expect(authRateLimit.enabled).toBe(true);
    expect(authRateLimit.storage).toBe("database");
    for (const path of ["/sign-in/email", "/sign-up/email", "/send-verification-email", "/request-password-reset", "/reset-password"]) {
      expect(authRateLimit.customRules[path as keyof typeof authRateLimit.customRules]).toBeDefined();
    }
    expect(authIpAddress.ipAddressHeaders[0]).toBe("x-real-ip");
  });

  it("returns 429 after the sign-in limit, per client IP, counted in the rate_limit table", async () => {
    const { max } = authRateLimit.customRules["/sign-in/email"];
    for (let i = 0; i < max; i++) expect((await signIn("1.2.3.4")).status).not.toBe(429);
    expect((await signIn("1.2.3.4")).status).toBe(429);
    expect((await signIn("5.6.7.8")).status).not.toBe(429);
    const rows = await db.select().from(schema.rateLimit);
    expect(rows.length).toBeGreaterThanOrEqual(2);
  });
});
