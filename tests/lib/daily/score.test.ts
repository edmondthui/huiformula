import { describe, expect, it } from "vitest";
import type { Category, Finding } from "@/lib/audit/types";
import { dailyScore } from "@/lib/daily/score";

const NOW = new Date("2026-12-13T06:00:00Z");
const ALL_CHECKS = new Set<Category>(["technical", "onPage", "schema", "images", "content", "aiReadiness"]);
const AUDIT = {
  categoryScores: { technical: 10, content: 70, onPage: 10, schema: 10, performance: 50, aiReadiness: 60, images: 10 },
  createdAt: "2026-12-01T10:00:00.000Z",
};

const finding = (over: Partial<Finding>): Finding => ({
  code: "X",
  category: "technical",
  severity: "high",
  url: null,
  message: "m",
  evidence: {},
  ...over,
});

describe("dailyScore", () => {
  it("recomputes technical, onPage, schema and images from today's findings", () => {
    const r = dailyScore({
      findings: [finding({ code: "A", category: "technical", severity: "high" }), finding({ code: "B", category: "images", severity: "low" })],
      measured: ALL_CHECKS,
      performance: { score: 80, measuredAt: NOW.toISOString() },
      lastAudit: AUDIT,
      now: NOW,
    });
    expect(r.categories.technical).toBe(90);
    expect(r.categories.onPage).toBe(100);
    expect(r.categories.schema).toBe(100);
    expect(r.categories.images).toBe(99);
  });

  it("score carries content and aiReadiness from latest audit with its date", () => {
    const r = dailyScore({
      // Content findings today must not replace the AI-judged audit value.
      findings: [finding({ code: "THIN", category: "content", severity: "critical" })],
      measured: ALL_CHECKS,
      performance: { score: 80, measuredAt: NOW.toISOString() },
      lastAudit: AUDIT,
      now: NOW,
    });
    expect(r.categories.content).toBe(70);
    expect(r.categories.aiReadiness).toBe(60);
    expect(r.carried).toEqual([
      { category: "content", from: AUDIT.createdAt },
      { category: "aiReadiness", from: AUDIT.createdAt },
    ]);
    expect(r.partial).toBe(false);
    expect(r.score).not.toBeNull();
  });

  it("with no audit, content and aiReadiness are null (not 0) and the score is partial", () => {
    const r = dailyScore({ findings: [], measured: ALL_CHECKS, performance: { score: 80, measuredAt: NOW.toISOString() }, lastAudit: null, now: NOW });
    expect(r.categories.content).toBeNull();
    expect(r.categories.aiReadiness).toBeNull();
    expect(r.carried).toEqual([]);
    expect(r.partial).toBe(true);
    // 100 * (22+20+10+5) + 80 * 10 over weight 67
    expect(r.score).toBe(Math.round((100 * 57 + 80 * 10) / 67));
  });

  it("today's performance is used and not marked carried", () => {
    const r = dailyScore({ findings: [], measured: ALL_CHECKS, performance: { score: 77, measuredAt: NOW.toISOString() }, lastAudit: AUDIT, now: NOW });
    expect(r.categories.performance).toBe(77);
    expect(r.carried.some((c) => c.category === "performance")).toBe(false);
  });

  it("performance up to 8 days old is carried with its date", () => {
    const at = "2026-12-05T06:00:00.000Z"; // exactly 8 days
    const r = dailyScore({ findings: [], measured: ALL_CHECKS, performance: { score: 66, measuredAt: at }, lastAudit: AUDIT, now: NOW });
    expect(r.categories.performance).toBe(66);
    expect(r.carried).toContainEqual({ category: "performance", from: at });
    expect(r.partial).toBe(false);
  });

  it("performance older than 8 days becomes null and score is partial", () => {
    const r = dailyScore({
      findings: [],
      measured: ALL_CHECKS,
      performance: { score: 66, measuredAt: "2026-12-04T05:59:59.000Z" },
      lastAudit: AUDIT,
      now: NOW,
    });
    expect(r.categories.performance).toBeNull();
    expect(r.carried.some((c) => c.category === "performance")).toBe(false);
    expect(r.partial).toBe(true);
    // Performance is left out of the weighted score, not counted as 0.
    const expected = Math.round((100 * 22 + 70 * 23 + 100 * 20 + 100 * 10 + 60 * 10 + 100 * 5) / 90);
    expect(r.score).toBe(expected);
  });

  it("an unmeasured check category is null, not 100", () => {
    const r = dailyScore({ findings: [], measured: new Set(), performance: { score: null, measuredAt: null }, lastAudit: null, now: NOW });
    expect(r.categories.technical).toBeNull();
    expect(r.score).toBeNull();
    expect(r.partial).toBe(true);
  });
});
