import { describe, expect, it } from "vitest";
import type { FetchLike } from "@/lib/crawl/safe-fetch";
import { cwvFindings, fetchCwv, type CwvResult } from "@/lib/audit/cwv";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const labAudits = {
  "largest-contentful-paint": { numericValue: 3100 },
  "cumulative-layout-shift": { numericValue: 0.07 },
};

describe("fetchCwv", () => {
  it("parses field data", async () => {
    const fetchImpl: FetchLike = async () =>
      json({
        loadingExperience: {
          metrics: {
            LARGEST_CONTENTFUL_PAINT_MS: { percentile: 2400 },
            INTERACTION_TO_NEXT_PAINT: { percentile: 180 },
            CUMULATIVE_LAYOUT_SHIFT_SCORE: { percentile: 8 },
          },
        },
        lighthouseResult: { categories: { performance: { score: 0.91 } }, audits: labAudits },
      });
    const [r] = await fetchCwv(["https://example.com/"], "KEY", fetchImpl);
    expect(r).toEqual({
      url: "https://example.com/",
      status: "measured",
      performanceScore: 91,
      lcpMs: 2400,
      inpMs: 180,
      cls: 0.08,
      source: "field",
    });
  });

  it("falls back to lab", async () => {
    const fetchImpl: FetchLike = async () =>
      json({ lighthouseResult: { categories: { performance: { score: 0.5 } }, audits: labAudits } });
    const [r] = await fetchCwv(["https://example.com/"], "KEY", fetchImpl);
    expect(r).toMatchObject({ status: "measured", performanceScore: 50, lcpMs: 3100, inpMs: null, cls: 0.07, source: "lab" });
  });

  it("calls PSI with mobile strategy and key", async () => {
    let called = "";
    const fetchImpl: FetchLike = async (u) => {
      called = u;
      return json({});
    };
    await fetchCwv(["https://example.com/a"], "KEY", fetchImpl);
    const u = new URL(called);
    expect(u.origin + u.pathname).toBe("https://www.googleapis.com/pagespeedonline/v5/runPagespeed");
    expect(u.searchParams.get("strategy")).toBe("mobile");
    expect(u.searchParams.get("category")).toBe("performance");
    expect(u.searchParams.get("url")).toBe("https://example.com/a");
  });

  it("PSI error -> not_measured with reason, never 0, and no key leak", async () => {
    const fetchImpl: FetchLike = async () => json({ error: { message: "bad key SECRETKEY" } }, 429);
    const [r] = await fetchCwv(["https://example.com/"], "SECRETKEY", fetchImpl);
    expect(r.status).toBe("not_measured");
    expect(JSON.stringify(r)).not.toContain("SECRETKEY");
    expect(JSON.stringify(r)).toContain("429");
    expect(r).not.toHaveProperty("performanceScore");
  });

  it("network error -> not_measured without key", async () => {
    const fetchImpl: FetchLike = async (u) => {
      throw new Error(`failed ${u}`);
    };
    const [r] = await fetchCwv(["https://example.com/"], "SECRETKEY", fetchImpl);
    expect(r.status).toBe("not_measured");
    expect(JSON.stringify(r)).not.toContain("SECRETKEY");
  });

  it("missing performance score -> not_measured", async () => {
    const fetchImpl: FetchLike = async () => json({ lighthouseResult: { categories: {}, audits: labAudits } });
    const [r] = await fetchCwv(["https://example.com/"], "KEY", fetchImpl);
    expect(r.status).toBe("not_measured");
  });
});

describe("cwvFindings", () => {
  it("all not_measured -> performanceScore null", () => {
    const results: CwvResult[] = [{ url: "https://a.com/", status: "not_measured", reason: "HTTP 500" }];
    expect(cwvFindings(results)).toEqual({ findings: [], performanceScore: null });
  });

  it("poor LCP finding and mean score", () => {
    const results: CwvResult[] = [
      { url: "https://a.com/", status: "measured", performanceScore: 40, lcpMs: 5200, inpMs: 600, cls: 0.3, source: "field" },
      { url: "https://a.com/b", status: "measured", performanceScore: 80, lcpMs: 2000, inpMs: null, cls: null, source: "lab" },
      { url: "https://a.com/c", status: "not_measured", reason: "HTTP 500" },
    ];
    const { findings, performanceScore } = cwvFindings(results);
    expect(performanceScore).toBe(60);
    expect(findings.map((f) => [f.code, f.severity, f.url])).toEqual([
      ["POOR_LCP", "high", "https://a.com/"],
      ["POOR_INP", "high", "https://a.com/"],
      ["POOR_CLS", "medium", "https://a.com/"],
    ]);
    expect(findings[0].category).toBe("performance");
    expect(findings[0].evidence).toEqual({ value: 5200, threshold: 4000, source: "field" });
  });
});
