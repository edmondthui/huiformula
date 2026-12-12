import { describe, expect, it } from "vitest";
import { WEIGHTS, categoryScore, computeScore } from "@/lib/audit/score";
import type { Category, Finding, Severity } from "@/lib/audit/types";

const f = (code: string, severity: Severity, category: Category = "technical"): Finding => ({
  code,
  category,
  severity,
  url: null,
  message: "m",
  evidence: {},
});

const none: Record<Category, number | null> = {
  technical: null,
  content: null,
  onPage: null,
  schema: null,
  performance: null,
  aiReadiness: null,
  images: null,
};

describe("computeScore", () => {
  it("weights sum to 100", () => {
    expect(Object.values(WEIGHTS).reduce((a, b) => a + b, 0)).toBe(100);
  });
  it("all null gives score null and partial", () => {
    expect(computeScore(none)).toMatchObject({ score: null, partial: true });
  });
  it("only technical = 80 gives score 80, partial", () => {
    expect(computeScore({ ...none, technical: 80 })).toMatchObject({ score: 80, partial: true });
  });
  it("renormalizes over measured categories and lists unmeasured", () => {
    const r = computeScore({ ...none, technical: 100, content: 50 });
    expect(r.score).toBe(Math.round((100 * 22 + 50 * 23) / 45));
    expect(r.notMeasured).toContain("images");
  });
  it("all measured is not partial", () => {
    const all = Object.fromEntries(Object.keys(WEIGHTS).map((k) => [k, 90])) as Record<Category, number>;
    expect(computeScore(all)).toEqual({ score: 90, partial: false, notMeasured: [] });
  });
});

describe("categoryScore", () => {
  it("one critical finding gives 75", () => {
    expect(categoryScore([f("A", "critical")], "technical", true)).toBe(75);
  });
  it("one code repeated 10x at high is capped at 70", () => {
    expect(categoryScore(Array.from({ length: 10 }, () => f("A", "high")), "technical", true)).toBe(70);
  });
  it("content with aiScore 60 and deterministic 90 gives 75", () => {
    expect(categoryScore([f("C", "high", "content")], "content", true, 60)).toBe(75);
  });
  it("not measured stays null, never 0", () => {
    expect(categoryScore([f("A", "critical")], "technical", false)).toBeNull();
    expect(categoryScore([], "technical", false, 50)).toBeNull();
  });
  it("ignores other categories and floors at 0", () => {
    expect(categoryScore([f("A", "critical", "images")], "technical", true)).toBe(100);
    const many = ["A", "B", "C", "D"].map((c) => f(c, "critical"));
    expect(categoryScore(many, "technical", true)).toBe(0);
  });
});
