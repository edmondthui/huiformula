import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectorError } from "@/lib/connectors/types";

const h = vi.hoisted(() => ({
  apply: vi.fn(),
  undo: vi.fn(),
  abandon: vi.fn(),
  item: [{ siteId: "site-1" }] as { siteId: string }[],
  Abort: class AbortTaskRunError extends Error {},
}));
const AbortTaskRunError = h.Abort;
vi.mock("@trigger.dev/sdk", () => ({ task: (cfg: unknown) => cfg, AbortTaskRunError: h.Abort }));
vi.mock("@/lib/db/client", () => ({
  db: { select: () => ({ from: () => ({ where: async () => h.item }) }) },
}));
vi.mock("@/lib/connectors/registry", () => ({ connectorForSite: async () => ({ platform: "wordpress" }) }));
vi.mock("@/lib/queue/apply", () => ({ applyItem: h.apply, undoItem: h.undo, abandonChangeItem: h.abandon }));

import { changeItem } from "@/trigger/change-item";

type Cfg = {
  id: string;
  queue: { name: string; concurrencyLimit: number };
  retry: { maxAttempts: number };
  run: (p: unknown, ctx: { ctx: { attempt: { number: number } } }) => Promise<unknown>;
  onFailure: (a: { payload: unknown }) => Promise<void>;
};
const cfg = changeItem as unknown as Cfg;
const run = (payload: unknown, attempt = 1) => cfg.run(payload, { ctx: { attempt: { number: attempt } } });

beforeEach(() => {
  h.apply.mockReset();
  h.undo.mockReset();
  h.abandon.mockReset();
  h.item = [{ siteId: "site-1" }];
});

describe("change-item task", () => {
  it("is one item at a time on the change-item queue, three attempts", () => {
    expect(cfg.id).toBe("change-item");
    expect(cfg.queue).toEqual({ name: "change-item", concurrencyLimit: 1 });
    expect(cfg.retry.maxAttempts).toBe(3);
  });

  it("applies or undoes; a later attempt may reclaim", async () => {
    h.apply.mockResolvedValue("applied");
    h.undo.mockResolvedValue("rolled_back");
    expect(await run({ itemId: "i", action: "apply" })).toEqual({ result: "applied" });
    expect(h.apply.mock.calls[0][4]).toEqual({ reclaim: false });
    await run({ itemId: "i", action: "apply" }, 2);
    expect(h.apply.mock.calls[1][4]).toEqual({ reclaim: true });
    expect(await run({ itemId: "i", action: "undo" })).toEqual({ result: "rolled_back" });
  });

  it("a paused site's apply ends cleanly (no retry); an undo still runs", async () => {
    h.apply.mockResolvedValue("paused");
    h.undo.mockResolvedValue("rolled_back");
    expect(await run({ itemId: "i", action: "apply" })).toEqual({ result: "paused" });
    expect(await run({ itemId: "i", action: "undo" })).toEqual({ result: "rolled_back" });
    expect(h.abandon).not.toHaveBeenCalled();
  });

  it("re-throws a transient WordPress error (Trigger retries) and aborts anything else", async () => {
    const transient = new ConnectorError("502", { transient: true });
    h.apply.mockRejectedValueOnce(transient);
    await expect(run({ itemId: "i", action: "apply" })).rejects.toBe(transient);
    h.apply.mockRejectedValueOnce(new ConnectorError("bad", {}));
    await expect(run({ itemId: "i", action: "apply" })).rejects.toBeInstanceOf(AbortTaskRunError);
    h.apply.mockRejectedValueOnce(new TypeError("bug"));
    await expect(run({ itemId: "i", action: "apply" })).rejects.toBeInstanceOf(AbortTaskRunError);
  });

  it("aborts a bad payload or a missing item; onFailure abandons the item", async () => {
    await expect(run({ itemId: "i", action: "delete" })).rejects.toBeInstanceOf(AbortTaskRunError);
    h.item = [];
    await expect(run({ itemId: "i", action: "apply" })).rejects.toBeInstanceOf(AbortTaskRunError);
    await cfg.onFailure({ payload: { itemId: "i", action: "undo" } });
    expect(h.abandon).toHaveBeenCalledWith(expect.anything(), "i", "undo");
  });
});
