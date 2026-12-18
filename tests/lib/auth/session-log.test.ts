import { createHmac } from "node:crypto";
import { inspect } from "node:util";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as schema from "@/lib/db/schema";

const SECRET = "test-secret-test-secret-test-secret";
const TOKEN = "Tok3nTok3nTok3nTok3nTok3nTok3n32";

const failing = vi.hoisted(() => ({
  query: async () => {
    throw Object.assign(new Error("Authentication timed out"), { code: "08P01" });
  },
}));
const failingDb = drizzle(failing as never, { schema });
vi.mock("@/lib/db/client", () => ({ db: failingDb }));

describe("a failed session lookup", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("is logged with its cause and never with the session token", async () => {
    vi.stubEnv("BETTER_AUTH_SECRET", SECRET);
    vi.stubEnv("BETTER_AUTH_URL", "http://localhost:3000");
    const logged: unknown[] = [];
    for (const level of ["error", "warn", "log"] as const) {
      vi.spyOn(console, level).mockImplementation((...args) => void logged.push(...args));
    }
    const { getSessionUser } = await import("@/lib/auth/auth");
    const signature = createHmac("sha256", SECRET).update(TOKEN).digest("base64");
    const cookie = `better-auth.session_token=${encodeURIComponent(`${TOKEN}.${signature}`)}`;

    const thrown = await getSessionUser(new Headers({ cookie })).then(
      () => null,
      (err: unknown) => err,
    );

    const text = logged.map((l) => inspect(l, { depth: 10 })).join("\n");
    expect(thrown).toBeTruthy();
    expect(text).toContain("Authentication timed out");
    expect(text).not.toContain(TOKEN);
    expect(inspect(thrown, { depth: 10 })).not.toContain(TOKEN);
  });
});

describe("a failed query", () => {
  it("names the query but none of its values, however it is printed", async () => {
    const err = await failingDb
      .select({ id: schema.user.id })
      .from(schema.user)
      .where(eq(schema.user.email, "person@example.com"))
      .then(
        () => null,
        (e: Error) => e,
      );
    expect(err?.message).toContain("Failed query: select");
    for (const printed of [err!.message, err!.stack, String(err), inspect(err, { depth: 10 }), JSON.stringify(err)]) {
      expect(printed).not.toContain("person@example.com");
    }
  });
});
