import { describe, expect, it } from "vitest";
import { clipToTokens, estimateCallTokens, estimateTokens } from "@/lib/ai/tokens";

describe("estimateTokens", () => {
  it("counts ASCII at 3 chars per token, rounding up", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abc")).toBe(1);
    expect(estimateTokens("abcd")).toBe(2);
  });

  it("counts every non-ASCII code unit as a token (never below chars/3)", () => {
    expect(estimateTokens("日本語")).toBe(3);
    expect(estimateTokens("ab日")).toBe(2);
    const s = "混".repeat(999) + "x".repeat(999);
    expect(estimateTokens(s)).toBeGreaterThanOrEqual(Math.ceil(s.length / 3));
  });

  it("call estimate = system + prompt + max output", () => {
    expect(estimateCallTokens("abc", "abcdef", 100)).toBe(103);
  });
});

describe("clipToTokens", () => {
  it("leaves short text alone", () => {
    expect(clipToTokens("hello", 10)).toBe("hello");
  });

  it("clips ASCII and CJK text to the token cap", () => {
    for (const text of ["a".repeat(100_000), "語".repeat(100_000), "a語".repeat(50_000)]) {
      const out = clipToTokens(text, 500);
      expect(estimateTokens(out)).toBeLessThanOrEqual(500);
      expect(out.endsWith("...")).toBe(true);
      expect(out.length).toBeGreaterThan(100);
    }
  });

  it("never splits a surrogate pair", () => {
    const out = clipToTokens("😀".repeat(100), 11);
    expect(estimateTokens(out)).toBeLessThanOrEqual(11);
    expect(out).toBe(`${"😀".repeat(5)}...`);
  });
});
