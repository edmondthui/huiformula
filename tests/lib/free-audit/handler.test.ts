import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDb } from "../../helpers/db";
import type { Db } from "@/lib/db/client";
import { handleFreeAudit, type FreeAuditHandlerDeps } from "@/lib/free-audit/handler";
import { freeAuditClaims } from "@/lib/db/schema";

let db: Db;
let enqueue: ReturnType<typeof vi.fn<(id: string) => Promise<void>>>;
let user: { id: string; email: string; emailVerified: boolean } | null;
let cap: number;

const deps = (): FreeAuditHandlerDeps => ({
  getUser: async () => user,
  db,
  enqueue,
  dailyTokenCap: () => cap,
  now: () => new Date("2026-12-12T10:00:00Z"),
});
const post = (body: unknown, headers: Record<string, string> = { "content-type": "application/json", "x-real-ip": "7.7.7.7", "x-forwarded-for": "6.6.6.6" }) =>
  handleFreeAudit(new Request("http://x/api/free-audit", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers }), deps());

beforeEach(async () => {
  db = await createTestDb();
  enqueue = vi.fn(async () => {});
  user = { id: "u1", email: "a@b.co", emailVerified: true };
  cap = 10_000_000;
});

describe("POST /api/free-audit handler", () => {
  it("401 when unauthenticated", async () => {
    user = null;
    expect((await post({ url: "example.com" })).status).toBe(401);
  });
  it("400 on malformed body", async () => {
    expect((await post("not json")).status).toBe(400);
    expect((await post({ url: 5 })).status).toBe(400);
  });
  it("415 unless JSON, 403 on a cross-site Origin, before touching the session", async () => {
    user = null;
    expect((await post({ url: "example.com" }, { "x-real-ip": "7.7.7.7" })).status).toBe(415);
    expect((await post({ url: "example.com" }, { "content-type": "application/json", origin: "https://evil.example" })).status).toBe(403);
  });
  it("records the last x-forwarded-for hop when x-real-ip is absent", async () => {
    await post({ url: "example.com" }, { "content-type": "application/json", "x-forwarded-for": "6.6.6.6, 7.7.7.8" });
    const [claim] = await db.select().from(freeAuditClaims);
    expect(claim.ip).toBe("7.7.7.8");
  });
  it("200 started, records x-real-ip", async () => {
    const res = await post({ url: "example.com" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ kind: "started" });
    const [claim] = await db.select().from(freeAuditClaims);
    expect(claim.ip).toBe("7.7.7.7");
  });
  it("202 queued over cap", async () => {
    cap = 1;
    const res = await post({ url: "example.com" });
    expect(res.status).toBe(202);
    expect(enqueue).not.toHaveBeenCalled();
  });
  it("maps denials to 4xx", async () => {
    expect((await post({ url: "localhost" })).status).toBe(400);
    user = { id: "u1", email: "a@b.co", emailVerified: false };
    expect((await post({ url: "example.com" })).status).toBe(403);
    user = { id: "u1", email: "a@b.co", emailVerified: true };
    await post({ url: "example.com" });
    user = { id: "u2", email: "c@d.co", emailVerified: true };
    expect((await post({ url: "www.example.com" })).status).toBe(409);
  });
});

describe("POST /api/free-audit handler with Turnstile", () => {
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

  it("verifies the token with the client IP, then runs the gate", async () => {
    siteverify.mockImplementation(async () => Response.json({ success: true }));
    const res = await post({ url: "example.com", turnstileToken: "tok" });
    expect(res.status).toBe(200);
    expect(JSON.parse(siteverify.mock.calls[0]![1].body as string)).toMatchObject({ response: "tok", remoteip: "7.7.7.7" });
    expect(await db.select().from(freeAuditClaims)).toHaveLength(1);
  });

  it("400 captcha_failed on a rejected or missing token, with no claim recorded", async () => {
    siteverify.mockImplementation(async () => Response.json({ success: false, "error-codes": ["invalid-input-response"] }));
    const res = await post({ url: "example.com", turnstileToken: "bad" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "captcha_failed" });
    expect((await post({ url: "example.com" })).status).toBe(400);
    expect(await db.select().from(freeAuditClaims)).toHaveLength(0);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("fails closed (503) when Cloudflare is unreachable", async () => {
    siteverify.mockRejectedValue(new TypeError("fetch failed"));
    const res = await post({ url: "example.com", turnstileToken: "tok" });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "captcha_unavailable" });
    expect(await db.select().from(freeAuditClaims)).toHaveLength(0);
  });

  it("does not call Cloudflare for unauthenticated or malformed requests", async () => {
    user = null;
    expect((await post({ url: "example.com", turnstileToken: "tok" })).status).toBe(401);
    user = { id: "u1", email: "a@b.co", emailVerified: true };
    expect((await post({ url: 5, turnstileToken: "tok" })).status).toBe(400);
    expect(siteverify).not.toHaveBeenCalled();
  });

  it("skipped when the secret is unset: no token needed, no Cloudflare call", async () => {
    vi.stubEnv("TURNSTILE_SECRET_KEY", "");
    expect((await post({ url: "example.com" })).status).toBe(200);
    expect(siteverify).not.toHaveBeenCalled();
  });
});
