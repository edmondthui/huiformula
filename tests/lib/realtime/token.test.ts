import { afterEach, describe, expect, it, vi } from "vitest";

const createPublicToken = vi.fn();
vi.mock("@trigger.dev/sdk", () => ({ auth: { createPublicToken: (...a: unknown[]) => createPublicToken(...a) } }));

import { createRunRealtimeToken, realtimeForRun } from "@/lib/realtime/token";

afterEach(() => {
  createPublicToken.mockReset();
  vi.restoreAllMocks();
});

describe("createRunRealtimeToken", () => {
  it("asks for a 1h read-only token scoped to exactly one run", async () => {
    createPublicToken.mockResolvedValue("tok");
    expect(await createRunRealtimeToken("run_1")).toBe("tok");
    expect(createPublicToken).toHaveBeenCalledWith({ scopes: { read: { runs: ["run_1"] } }, expirationTime: "1h" });
  });
});

describe("realtimeForRun", () => {
  it("returns null without minting a token when there is no Trigger run id", async () => {
    expect(await realtimeForRun(null)).toBeNull();
    expect(createPublicToken).not.toHaveBeenCalled();
  });

  it("returns the id and token", async () => {
    createPublicToken.mockResolvedValue("tok");
    expect(await realtimeForRun("run_1")).toEqual({ triggerRunId: "run_1", token: "tok" });
  });

  it("returns null and logs a non-secret message when token creation throws", async () => {
    createPublicToken.mockRejectedValue(new Error("secret-key-abc leaked"));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await realtimeForRun("run_1")).toBeNull();
    expect(JSON.stringify(err.mock.calls)).not.toContain("secret-key-abc");
  });
});
