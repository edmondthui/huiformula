import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

function page(tasks: string[]) {
  return { async *[Symbol.asyncIterator]() { for (const task of tasks) yield { task }; } };
}

async function load(list: ReturnType<typeof vi.fn>) {
  vi.doMock("@trigger.dev/sdk", () => ({ schedules: { list } }));
  return import("@/lib/free-audit/trigger-guard");
}

describe("assertTriggerProject", () => {
  it("passes when the HUI schedule is visible, and caches success per process", async () => {
    const list = vi.fn(() => page(["other", "release-queued-free-audits"]));
    const { assertTriggerProject } = await load(list);
    await assertTriggerProject();
    await assertTriggerProject();
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("throws TriggerMisconfiguredError and logs a secret-free error when the schedule is absent", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { assertTriggerProject, TriggerMisconfiguredError } = await load(vi.fn(() => page(["foreign-task"])));
    await expect(assertTriggerProject()).rejects.toBeInstanceOf(TriggerMisconfiguredError);
    expect(err).toHaveBeenCalledWith("Trigger.dev key does not belong to the HUI production project; audits cannot start");
  });

  it("treats an auth/API error as misconfigured without logging the underlying error", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const list = vi.fn(() => { throw new Error("401 tr_prod_SECRETKEY"); });
    const { assertTriggerProject, TriggerMisconfiguredError } = await load(list);
    await expect(assertTriggerProject()).rejects.toBeInstanceOf(TriggerMisconfiguredError);
    expect(JSON.stringify(err.mock.calls)).not.toContain("SECRETKEY");
  });

  it("does not cache failures: re-checks on the next call and recovers", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const list = vi.fn().mockReturnValueOnce(page([])).mockReturnValue(page(["release-queued-free-audits"]));
    const { assertTriggerProject } = await load(list);
    await expect(assertTriggerProject()).rejects.toThrow();
    await expect(assertTriggerProject()).resolves.toBeUndefined();
    expect(list).toHaveBeenCalledTimes(2);
  });
});
