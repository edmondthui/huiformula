import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDb } from "../../helpers/db";
import type { Db } from "@/lib/db/client";
import { requestFreeAudit } from "@/lib/free-audit/gate";
import { notifyFreeAuditFinished } from "@/lib/free-audit/notify";
import { eq } from "drizzle-orm";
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
  it("without BETTER_AUTH_URL: warns, sends nothing (never a relative link), and does not claim the notify", async () => {
    delete process.env.BETTER_AUTH_URL;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const runId = await freeRun();
    await db.update(runs).set({ status: "succeeded" });
    const send = vi.fn<(m: { to: string; subject: string; html: string }) => Promise<void>>(async () => {});
    await notifyFreeAuditFinished(db, runId, send);
    expect(send).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("BETTER_AUTH_URL"));
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run!.notifiedAt).toBeNull();
    warn.mockRestore();
  });

  it("emails the owner a link to the report", async () => {
    const runId = await freeRun();
    await db.update(runs).set({ status: "succeeded" });
    const send = vi.fn<(m: { to: string; subject: string; html: string }) => Promise<void>>(async () => {});
    await notifyFreeAuditFinished(db, runId, send);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ to: "a@b.co", subject: "Your HUI audit is ready" }));
    expect(send.mock.calls[0]![0].html).toContain(`https://hui.test/audits/${runId}`);
  });
  it("sends nothing while the run is still queued or running", async () => {
    const runId = await freeRun();
    const send = vi.fn<(m: { to: string; subject: string; html: string }) => Promise<void>>(async () => {});
    await notifyFreeAuditFinished(db, runId, send);
    await db.update(runs).set({ status: "running" });
    await notifyFreeAuditFinished(db, runId, send);
    expect(send).not.toHaveBeenCalled();
  });
  it("sends once per run, with the message matching the DB status", async () => {
    const runId = await freeRun();
    await db.update(runs).set({ status: "failed" }).where(eq(runs.id, runId));
    const send = vi.fn<(m: { to: string; subject: string; html: string }) => Promise<void>>(async () => {});
    await notifyFreeAuditFinished(db, runId, send);
    await notifyFreeAuditFinished(db, runId, send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].subject).toBe("Your HUI audit could not be completed");
  });
  it("swallows email failures", async () => {
    const runId = await freeRun();
    await db.update(runs).set({ status: "failed" });
    await expect(notifyFreeAuditFinished(db, runId, async () => { throw new Error("x"); })).resolves.toBeUndefined();
  });
  it("emails the owner of a beta run too", async () => {
    const runId = await freeRun();
    await db.update(runs).set({ mode: "beta", status: "succeeded" });
    const send = vi.fn<(m: { to: string; subject: string; html: string }) => Promise<void>>(async () => {});
    await notifyFreeAuditFinished(db, runId, send);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![0].html).toContain(`/audits/${runId}`);
  });
  it("skips paid runs", async () => {
    const runId = await freeRun();
    await db.update(runs).set({ mode: "paid", status: "succeeded" });
    const send = vi.fn(async () => {});
    await notifyFreeAuditFinished(db, runId, send);
    expect(send).not.toHaveBeenCalled();
  });
});
