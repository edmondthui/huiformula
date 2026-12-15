import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDb } from "../../helpers/db";
import type { Db } from "@/lib/db/client";
import { rateLimitEvents } from "@/lib/db/schema";
import { sendThrottledAuthEmail } from "@/lib/auth/email-throttle";

let db: Db;
let send: ReturnType<typeof vi.fn<(msg: { to: string; subject: string; html: string }) => Promise<void>>>;
beforeAll(async () => {
  db = await createTestDb();
});
beforeEach(async () => {
  await db.delete(rateLimitEvents);
  send = vi.fn(async () => {});
});

const MIN = 60_000;
const t0 = new Date("2026-12-14T10:00:00Z").getTime();
const go = (to: string, ms: number) =>
  sendThrottledAuthEmail({ db, send, now: () => new Date(t0 + ms) }, "verify", { to, subject: "s", html: "h" });

describe("sendThrottledAuthEmail", () => {
  it("sends at most one per 5 minutes per address, silently skipping the rest", async () => {
    expect(await go("A@b.co", 0)).toBe("sent");
    expect(await go("a@b.co", MIN)).toBe("skipped"); // same address, case-insensitive
    expect(await go("other@b.co", MIN)).toBe("sent");
    expect(await go("a@b.co", 5 * MIN + 1)).toBe("sent");
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("caps at 5 per day per address", async () => {
    for (let i = 0; i < 5; i++) expect(await go("a@b.co", i * 6 * MIN)).toBe("sent");
    expect(await go("a@b.co", 5 * 6 * MIN)).toBe("skipped");
    expect(await go("a@b.co", 24 * 60 * MIN + 1)).toBe("sent");
    expect(send).toHaveBeenCalledTimes(6);
  });

  it("logs and swallows send failures so signup still succeeds", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    send.mockRejectedValueOnce(new Error("resend down"));
    expect(await go("a@b.co", 0)).toBe("failed");
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });
});
