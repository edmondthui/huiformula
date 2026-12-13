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
