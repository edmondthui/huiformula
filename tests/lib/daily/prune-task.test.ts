import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ prune: vi.fn(), shopify: vi.fn() }));
vi.mock("@trigger.dev/sdk", () => ({ schedules: { task: (cfg: unknown) => cfg } }));
vi.mock("@/lib/db/client", () => ({ db: {} }));
vi.mock("@/lib/daily/prune", () => ({ pruneSiteData: h.prune, shopifyDaily: h.shopify }));

import { pruneData } from "@/trigger/prune-data";

const cfg = pruneData as unknown as { run: () => Promise<unknown> };

beforeEach(() => {
  h.prune.mockReset().mockResolvedValue({ snapshots: 1 });
  h.shopify.mockReset().mockResolvedValue({ refreshed: 0, failed: 0, checked: 2, billingChecked: 1, billingFailed: 0 });
});

describe("prune-data task", () => {
  it("prunes, then runs the Shopify upkeep", async () => {
    expect(await cfg.run()).toEqual({ snapshots: 1, shopify: { refreshed: 0, failed: 0, checked: 2, billingChecked: 1, billingFailed: 0 } });
  });

  it("a failed prune still runs the Shopify upkeep (token keepalive), then fails the run, logging the error's name only", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const down = Object.assign(new Error("connection to db.secret-host failed"), { name: "DbDownError" });
    h.prune.mockRejectedValueOnce(down);
    await expect(cfg.run()).rejects.toBe(down);
    expect(h.shopify).toHaveBeenCalledTimes(1);
    expect(error.mock.calls.map((c) => c.join(" ")).join("\n")).toContain("DbDownError");
    expect(error.mock.calls.map((c) => c.join(" ")).join("\n")).not.toContain("secret-host");
    error.mockRestore();
  });

  it("when the upkeep fails too, the run fails with the prune's error (not masked), and both names are logged", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const down = Object.assign(new Error("prune failed"), { name: "DbDownError" });
    const upkeep = Object.assign(new Error("shopify failed for shpat_secret"), { name: "ShopifyDownError" });
    h.prune.mockRejectedValueOnce(down);
    h.shopify.mockRejectedValueOnce(upkeep);
    await expect(cfg.run()).rejects.toBe(down);
    const logged = error.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(logged).toContain("DbDownError");
    expect(logged).toContain("ShopifyDownError");
    expect(logged).not.toContain("shpat_secret");
    error.mockRestore();
  });
});
