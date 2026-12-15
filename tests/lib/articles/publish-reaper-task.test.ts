import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ reapRuns: vi.fn(), reapPublishing: vi.fn() }));
vi.mock("@trigger.dev/sdk", () => ({
  schedules: { task: (cfg: unknown) => cfg },
  runs: { retrieve: vi.fn() },
  NotFoundError: class NotFoundError extends Error {},
}));
vi.mock("@/lib/db/client", () => ({ db: {} }));
vi.mock("@/lib/free-audit/enqueue", () => ({ enqueueAuditRun: vi.fn() }));
vi.mock("@/lib/free-audit/notify", () => ({ notifyFreeAuditFinished: vi.fn() }));
vi.mock("@/lib/free-audit/reaper", () => ({ reapStuckRuns: h.reapRuns }));
vi.mock("@/lib/articles/publish", () => ({ reapStuckPublishing: h.reapPublishing }));

import { reapStuckRunsTask } from "@/trigger/reap-stuck-runs";

const cfg = reapStuckRunsTask as unknown as { run: () => Promise<unknown> };

beforeEach(() => {
  h.reapRuns.mockReset().mockResolvedValue({ requeued: [], failed: ["r1"] });
  h.reapPublishing.mockReset().mockResolvedValue(["a1", "a2"]);
});

describe("reap-stuck-runs task", () => {
  it("also gives back articles stuck publishing", async () => {
    expect(await cfg.run()).toEqual({ requeued: 0, failed: 1, publishing: 2 });
    expect(h.reapPublishing).toHaveBeenCalledTimes(1);
  });
});
