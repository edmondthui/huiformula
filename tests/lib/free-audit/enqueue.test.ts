import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

/** Fresh module per test: the "warned" flag is per process. */
const load = async () => (await import("@/lib/free-audit/enqueue")).getDailyTokenCap;

describe("getDailyTokenCap (fails closed)", () => {
  it.each([undefined, "", "abc", "0", "-5", "1.5"])("returns 0 and warns for %j", async (v) => {
    vi.stubEnv("HUI_FREE_DAILY_TOKEN_CAP", v ?? "");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const getDailyTokenCap = await load();
    expect(getDailyTokenCap()).toBe(0);
    expect(warn).toHaveBeenCalledWith("HUI_FREE_DAILY_TOKEN_CAP is not set; free audits will queue");
  });

  it("warns only once per process", async () => {
    vi.stubEnv("HUI_FREE_DAILY_TOKEN_CAP", "");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const getDailyTokenCap = await load();
    getDailyTokenCap();
    getDailyTokenCap();
    getDailyTokenCap();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("returns a positive integer as is", async () => {
    vi.stubEnv("HUI_FREE_DAILY_TOKEN_CAP", "500000");
    expect((await load())()).toBe(500000);
  });
});

describe("enqueueAuditRun stores the Trigger run id", () => {
  async function setup(trigger: ReturnType<typeof vi.fn>) {
    vi.doMock("@trigger.dev/sdk", () => ({
      idempotencyKeys: { create: vi.fn(async (k: string) => `key:${k}`) },
      tasks: { trigger },
    }));
    const { enqueueAuditRun } = await import("@/lib/free-audit/enqueue");
    const { createTestDb } = await import("../../helpers/db");
    const { runs, sites } = await import("@/lib/db/schema");
    const { eq } = await import("drizzle-orm");
    const db = await createTestDb();
    const [site] = await db.insert(sites).values({ accountId: "a1", url: "https://example.com", domain: "example.com" }).returning();
    const [run] = await db.insert(runs).values({ siteId: site!.id, type: "audit", mode: "free", tokenBudget: 1000 }).returning();
    const read = async () => (await db.select().from(runs).where(eq(runs.id, run!.id)))[0]!.triggerRunId;
    return { enqueueAuditRun, db, runId: run!.id, read };
  }

  it("saves the handle id with a global idempotency key, and overwrites on an idempotent re-trigger", async () => {
    const trigger = vi.fn(async () => ({ id: "run_abc" }));
    const { enqueueAuditRun, db, runId, read } = await setup(trigger);
    expect(await read()).toBeNull();
    await enqueueAuditRun(runId, db);
    expect(trigger).toHaveBeenCalledWith("audit-run", { runId }, { idempotencyKey: `key:${runId}` });
    expect(await read()).toBe("run_abc");
    await enqueueAuditRun(runId, db);
    expect(await read()).toBe("run_abc");
  });

  it("does not store anything (and rethrows) when the trigger call fails", async () => {
    const trigger = vi.fn(async () => {
      throw new Error("down");
    });
    const { enqueueAuditRun, db, runId, read } = await setup(trigger);
    await expect(enqueueAuditRun(runId, db)).rejects.toThrow("down");
    expect(await read()).toBeNull();
  });
});

describe("enqueueAuditRun when the link cannot be stored", () => {
  it("logs a non-secret message and does not fail the hand-off", async () => {
    vi.doMock("@trigger.dev/sdk", () => ({
      idempotencyKeys: { create: vi.fn(async () => "k") },
      tasks: { trigger: vi.fn(async () => ({ id: "run_abc" })) },
    }));
    const { enqueueAuditRun } = await import("@/lib/free-audit/enqueue");
    const failing = {
      update: () => {
        throw new Error("password=hunter2");
      },
    } as never;
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(enqueueAuditRun("r1", failing)).resolves.toBeUndefined();
    expect(err).toHaveBeenCalledWith("trigger_run_id update failed:", "Error");
  });
});
