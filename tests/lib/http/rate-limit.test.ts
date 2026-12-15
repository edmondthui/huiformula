import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDb } from "../../helpers/db";
import type { Db } from "@/lib/db/client";
import { rateLimitEvents } from "@/lib/db/schema";
import { consumeRateLimit } from "@/lib/http/rate-limit";

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
});
beforeEach(async () => {
  await db.delete(rateLimitEvents);
});

const HOUR = 60 * 60 * 1000;
const t0 = new Date("2026-12-14T10:00:00Z");
const at = (ms: number) => new Date(t0.getTime() + ms);

describe("consumeRateLimit", () => {
  it("allows up to max events per window, then refuses until the window slides", async () => {
    const limits = [{ windowMs: HOUR, max: 2 }];
    expect(await consumeRateLimit(db, { bucket: "b", key: "1.1.1.1", limits, now: at(0) })).toBe(true);
    expect(await consumeRateLimit(db, { bucket: "b", key: "1.1.1.1", limits, now: at(1000) })).toBe(true);
    expect(await consumeRateLimit(db, { bucket: "b", key: "1.1.1.1", limits, now: at(2000) })).toBe(false);
    // Refused attempts are not recorded, so they don't extend the lockout.
    expect(await db.select().from(rateLimitEvents)).toHaveLength(2);
    expect(await consumeRateLimit(db, { bucket: "b", key: "1.1.1.1", limits, now: at(HOUR + 1) })).toBe(true);
  });

  it("keys are independent per bucket and per subject, and stored hashed", async () => {
    const limits = [{ windowMs: HOUR, max: 1 }];
    expect(await consumeRateLimit(db, { bucket: "a", key: "x@y.co", limits, now: t0 })).toBe(true);
    expect(await consumeRateLimit(db, { bucket: "b", key: "x@y.co", limits, now: t0 })).toBe(true);
    expect(await consumeRateLimit(db, { bucket: "a", key: "z@y.co", limits, now: t0 })).toBe(true);
    expect(await consumeRateLimit(db, { bucket: "a", key: "x@y.co", limits, now: t0 })).toBe(false);
    const rows = await db.select().from(rateLimitEvents);
    expect(rows.every((r) => /^[0-9a-f]{64}$/.test(r.key))).toBe(true);
  });

  it("enforces every limit at once (short cooldown and daily cap)", async () => {
    const limits = [
      { windowMs: 5 * 60 * 1000, max: 1 },
      { windowMs: 24 * HOUR, max: 3 },
    ];
    const go = (ms: number) => consumeRateLimit(db, { bucket: "v", key: "k", limits, now: at(ms) });
    expect(await go(0)).toBe(true);
    expect(await go(60_000)).toBe(false); // cooldown
    expect(await go(6 * 60_000)).toBe(true);
    expect(await go(12 * 60_000)).toBe(true);
    expect(await go(18 * 60_000)).toBe(false); // daily cap
    expect(await go(24 * HOUR + 1)).toBe(true);
  });

  it("prunes the bucket's events older than the longest window", async () => {
    const limits = [{ windowMs: HOUR, max: 5 }];
    await consumeRateLimit(db, { bucket: "p", key: "old", limits, now: at(0) });
    await consumeRateLimit(db, { bucket: "p", key: "new", limits, now: at(2 * HOUR) });
    const rows = await db.select().from(rateLimitEvents);
    expect(rows).toHaveLength(1);
  });

  it("is safe under concurrent calls for the same key", async () => {
    const limits = [{ windowMs: HOUR, max: 3 }];
    const results = await Promise.all(Array.from({ length: 8 }, () => consumeRateLimit(db, { bucket: "c", key: "k", limits, now: t0 })));
    expect(results.filter(Boolean)).toHaveLength(3);
  });
});
