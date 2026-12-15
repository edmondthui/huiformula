import { describe, expect, it } from "vitest";
import { INTENTS, INTENT_HINTS, INTENT_LABELS, TOPIC_KINDS, TOPIC_KIND_LABELS, TOPIC_LIMITS, isIntent, isTopicKind, queryKey } from "@/lib/topics/types";

describe("queryKey", () => {
  it("normalises punctuation, case and spacing", () => {
    expect(queryKey("  Best Burr-Grinder, under $100? ")).toBe("best burr grinder under 100");
  });
  it("keeps accented letters", () => {
    expect(queryKey("Café frío: receta")).toBe("café frío receta");
  });
  it("handles full-width spaces and CJK", () => {
    expect(queryKey("コーヒー　保存")).toBe("コーヒー 保存");
  });
  it("returns empty for punctuation only", () => {
    expect(queryKey("!!!")).toBe("");
  });
});

describe("intents", () => {
  it("validates intents case-sensitively", () => {
    expect(isIntent("commercial")).toBe(true);
    expect(isIntent("Commercial")).toBe(false);
    expect(isIntent(undefined)).toBe(false);
  });
  it("has a label and hint for every intent", () => {
    for (const i of INTENTS) {
      expect(INTENT_LABELS[i]).toBeTruthy();
      expect(INTENT_HINTS[i]).toBeTruthy();
    }
    expect(TOPIC_LIMITS).toEqual({ title: 120, query: 100, reason: 300 });
  });
});

describe("topic kinds", () => {
  it("validates kinds", () => {
    expect(TOPIC_KINDS).toEqual(["new", "improve"]);
    expect(isTopicKind("improve")).toBe(true);
    expect(isTopicKind("rewrite")).toBe(false);
    expect(isTopicKind(undefined)).toBe(false);
  });
  it("has labels", () => {
    expect(TOPIC_KIND_LABELS).toEqual({ new: "New article", improve: "Improve page" });
  });
});

describe("topic kinds", () => {
  it("validates kinds", () => {
    expect(TOPIC_KINDS).toEqual(["new", "improve"]);
    expect(isTopicKind("improve")).toBe(true);
    expect(isTopicKind("rewrite")).toBe(false);
    expect(isTopicKind(undefined)).toBe(false);
  });
  it("has labels", () => {
    expect(TOPIC_KIND_LABELS).toEqual({ new: "New article", improve: "Improve page" });
  });
});
