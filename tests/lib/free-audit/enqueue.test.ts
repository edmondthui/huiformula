import { afterEach, describe, expect, it, vi } from "vitest";
import { getDailyTokenCap } from "@/lib/free-audit/enqueue";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("getDailyTokenCap (fails closed)", () => {
  it.each([undefined, "", "abc", "0", "-5", "1.5"])("returns 0 and warns for %j", (v) => {
    if (v === undefined) vi.stubEnv("HUI_FREE_DAILY_TOKEN_CAP", "");
    else vi.stubEnv("HUI_FREE_DAILY_TOKEN_CAP", v);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(getDailyTokenCap()).toBe(0);
    expect(warn).toHaveBeenCalledWith("HUI_FREE_DAILY_TOKEN_CAP is not set; free audits will queue");
  });
  it("returns a positive integer as is", () => {
    vi.stubEnv("HUI_FREE_DAILY_TOKEN_CAP", "500000");
    expect(getDailyTokenCap()).toBe(500000);
  });
});
