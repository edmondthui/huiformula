import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDb } from "../../helpers/db";
import type { Db } from "@/lib/db/client";
import { platformSpendDaily, runs } from "@/lib/db/schema";
import { requestFreeAudit, FREE_TOKEN_BUDGET } from "@/lib/free-audit/gate";
import { releaseQueuedFreeAudits } from "@/lib/free-audit/release";

const T0 = new Date("2026-12-12T10:00:00Z");
let db: Db;

async function queueUser(n: number, at: Date) {
  const d = await requestFreeAudit({
    db, user: { id: `u${n}`, emailVerified: true }, rawUrl: `site${n}.com`, ip: `4.4.4.${n}`,
    now: at, dailyTokenCap: 0, enqueue: async () => {},
  });
  expect(d.kind).toBe("queued");
  return (d as { runId: string }).runId;
}

beforeEach(async () => {
  db = await createTestDb();
});

describe("releaseQueuedFreeAudits", () => {
  it("starts queued runs FIFO while the cap allows, then stops", async () => {
    const r1 = await queueUser(1, new Date(T0.getTime() - 3000));
    const r2 = await queueUser(2, new Date(T0.getTime() - 2000));
    const r3 = await queueUser(3, new Date(T0.getTime() - 1000));
    const enqueue = vi.fn<(id: string) => Promise<void>>(async () => {});
    const started = await releaseQueuedFreeAudits({ db, now: T0, dailyTokenCap: FREE_TOKEN_BUDGET * 2, enqueue });
    expect(started).toEqual([r1, r2]);
    expect(enqueue.mock.calls.map((c) => c[0])).toEqual([r1, r2]);
    const [spend] = await db.select().from(platformSpendDaily);
    expect(spend.tokens).toBe(FREE_TOKEN_BUDGET * 2);
    const [first] = await db.select({ d: runs.spendDay }).from(runs).where(eq(runs.id, r1));
    expect(first.d).toBe("2026-12-12");
    // r3 still queued; a second pass with no headroom starts nothing
    expect(await releaseQueuedFreeAudits({ db, now: T0, dailyTokenCap: FREE_TOKEN_BUDGET * 2, enqueue })).toEqual([]);
    const [row] = await db.select().from(runs).where(eq(runs.id, r3));
    expect(row.status).toBe("queued");
  });

  it("a failed enqueue releases its reservation and stops the pass", async () => {
    await queueUser(1, T0);
    const enqueue = vi.fn(async () => { throw new Error("down"); });
    expect(await releaseQueuedFreeAudits({ db, now: T0, dailyTokenCap: FREE_TOKEN_BUDGET * 5, enqueue })).toEqual([]);
    const [spend] = await db.select().from(platformSpendDaily);
    expect(spend.tokens).toBe(0);
  });
});
