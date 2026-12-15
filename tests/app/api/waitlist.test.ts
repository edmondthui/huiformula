import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
