import { describe, expect, it } from "vitest";
import { estimateCostUsd } from "@/lib/ai/prices";

describe("estimateCostUsd", () => {
  it("is null for an unknown model, never 0", () => {
    expect(estimateCostUsd("unknown-model", 1000, 1000)).toBeNull();
  });

  it("prices the tested model per million tokens", () => {
    expect(estimateCostUsd("google/gemini-2.5-flash-lite", 1_000_000, 1_000_000)).toBeCloseTo(0.5, 6);
  });

  it("prices input and output separately", () => {
    expect(estimateCostUsd("claude-opus-5-5", 500_000, 100_000)).toBeCloseTo(4, 6);
  });
});
