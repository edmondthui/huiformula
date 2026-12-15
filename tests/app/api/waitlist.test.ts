import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDb } from "../../helpers/db";
import type { Db } from "@/lib/db/client";
import { rateLimitEvents, waitlist } from "@/lib/db/schema";

const state = vi.hoisted(() => ({ db: null as unknown as Db }));
vi.mock("@/lib/db/client", () => ({ db: new Proxy({}, { get: (_t, k) => Reflect.get(state.db, k) }) }));

const { POST } = await import("@/app/api/waitlist/route");

const post = (body: unknown, headers: Record<string, string> = {}) =>
  POST(
    new Request("https://hui.test/api/waitlist", {
      method: "POST",
      headers: { "content-type": "application/json", "x-real-ip": "1.1.1.1", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );

beforeAll(async () => {
  state.db = await createTestDb();
});
beforeEach(async () => {
  await state.db.delete(waitlist);
  await state.db.delete(rateLimitEvents);
});

describe("POST /api/waitlist", () => {
  it("adds the email, idempotently", async () => {
    expect((await post({ email: "A@b.co" })).status).toBe(200);
    expect((await post({ email: "a@b.co" })).status).toBe(200);
    expect(await state.db.select().from(waitlist)).toHaveLength(1);
  });

  it("400 on a bad email", async () => {
    expect((await post({ email: "nope" })).status).toBe(400);
  });

  it("415 unless JSON, 403 on a cross-site Origin", async () => {
    expect((await post({ email: "a@b.co" }, { "content-type": "text/plain" })).status).toBe(415);
    expect((await post({ email: "a@b.co" }, { origin: "https://evil.example" })).status).toBe(403);
    expect(await state.db.select().from(waitlist)).toHaveLength(0);
  });

  it("429 after 5 signups per hour from one IP; other IPs unaffected", async () => {
    for (let i = 0; i < 5; i++) expect((await post({ email: `u${i}@b.co` })).status).toBe(200);
    const res = await post({ email: "u5@b.co" });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "rate_limited" });
    expect((await post({ email: "u5@b.co" }, { "x-real-ip": "2.2.2.2" })).status).toBe(200);
  });
});

describe("POST /api/waitlist with Turnstile", () => {
  const siteverify = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
  beforeEach(() => {
    vi.stubEnv("TURNSTILE_SECRET_KEY", "secret-1");
    vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "site-1");
    siteverify.mockReset();
    vi.stubGlobal("fetch", siteverify);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("verifies the token with the client IP, then adds the email", async () => {
    siteverify.mockImplementation(async () => Response.json({ success: true }));
    expect((await post({ email: "a@b.co", turnstileToken: "tok" })).status).toBe(200);
    expect(JSON.parse(siteverify.mock.calls[0]![1].body as string)).toMatchObject({ response: "tok", remoteip: "1.1.1.1" });
    expect(await state.db.select().from(waitlist)).toHaveLength(1);
  });

  it("400 captcha_failed on a rejected or missing token, without using the IP's rate limit", async () => {
    siteverify.mockImplementation(async () => Response.json({ success: false }));
    for (let i = 0; i < 6; i++) {
      const res = await post({ email: `u${i}@b.co`, turnstileToken: "bad" });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "captcha_failed" });
    }
    expect((await post({ email: "a@b.co" })).status).toBe(400);
    expect(await state.db.select().from(rateLimitEvents)).toHaveLength(0);
    expect(await state.db.select().from(waitlist)).toHaveLength(0);
  });

  it("fails open when Cloudflare is unreachable: the signup is kept", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    siteverify.mockRejectedValue(new TypeError("fetch failed"));
    expect((await post({ email: "a@b.co", turnstileToken: "tok" })).status).toBe(200);
    expect(await state.db.select().from(waitlist)).toHaveLength(1);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("skipped when the site key is unset: no token needed, no Cloudflare call", async () => {
    vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "");
    expect((await post({ email: "a@b.co" })).status).toBe(200);
    expect(siteverify).not.toHaveBeenCalled();
  });
});
