import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDb } from "../../helpers/db";
import type { Db } from "@/lib/db/client";
import { requestFreeAudit } from "@/lib/free-audit/gate";
import { notifyFreeAuditFinished } from "@/lib/free-audit/notify";
import { runs, user } from "@/lib/db/schema";

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  process.env.BETTER_AUTH_URL = "https://hui.test";
});

async function freeRun() {
  await db.insert(user).values({ id: "u1", name: "A", email: "a@b.co", emailVerified: true });
  const d = await requestFreeAudit({
    db, user: { id: "u1", emailVerified: true }, rawUrl: "example.com", ip: "1.1.1.1",
    now: new Date(), dailyTokenCap: 1e9, enqueue: async () => {},
  });
  return (d as { runId: string }).runId;
}

describe("notifyFreeAuditFinished", () => {
  it("emails the owner a link to the report", async () => {
    const runId = await freeRun();
    const send = vi.fn<(m: { to: string; subject: string; html: string }) => Promise<void>>(async () => {});
    await notifyFreeAuditFinished(db, runId, "succeeded", send);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ to: "a@b.co", subject: "Your HUI audit is ready" }));
    expect(send.mock.calls[0]![0].html).toContain(`https://hui.test/audits/${runId}`);
  });
  it("swallows email failures", async () => {
    const runId = await freeRun();
    await expect(notifyFreeAuditFinished(db, runId, "failed", async () => { throw new Error("x"); })).resolves.toBeUndefined();
  });
  it("skips paid runs", async () => {
    const runId = await freeRun();
    await db.update(runs).set({ mode: "paid" });
    const send = vi.fn(async () => {});
    await notifyFreeAuditFinished(db, runId, "succeeded", send);
    expect(send).not.toHaveBeenCalled();
  });
});
