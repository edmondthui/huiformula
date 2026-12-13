import type { generateText } from "ai";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { dbStepRecorder } from "@/lib/ai/run-ai-step";
import { estimateCallTokens, estimateTokens } from "@/lib/ai/tokens";
import { executeAudit, type AuditDeps } from "@/lib/audit/pipeline";
import { maxStepEstimates, FREE_SAMPLE_SIZE } from "@/lib/audit/estimate";
import type { CrawlResult } from "@/lib/crawl/crawler";
import { extractPage } from "@/lib/crawl/extract";
import type { Db } from "@/lib/db/client";
import { runs, runSteps, sites } from "@/lib/db/schema";
import { FREE_TOKEN_BUDGET } from "@/lib/free-audit/gate";
import { createTestDb } from "../../helpers/db";

type Generate = typeof generateText;
const O = "https://example.com";

/** A hostile page: every page-derived field is enormous. `unit` is the repeated text. */
function hugePage(path: string, unit: string, links: string[]): ReturnType<typeof extractPage> {
  const big = (n: number) => unit.repeat(Math.ceil(n / unit.length));
  const headings = (tag: string) => Array.from({ length: 40 }, () => `<${tag}>${big(5_000)}</${tag}>`).join("");
  const types = Array.from({ length: 50 }, (_, i) => `{"@type":"${big(2_000)}${i}"}`).join(",");
  const html = `<html><head><title>${big(20_000)}</title><meta name="description" content="${big(20_000)}">
<script type="application/ld+json">[${types}]</script></head>
<body>${headings("h1")}${headings("h2")}${headings("h3")}<p>${big(200_000)}</p>
${links.map((l) => `<a href="${l}">x</a>`).join("")}</body></html>`;
  return extractPage(
    { url: `${O}${path}`, status: 200, redirectChain: [], contentType: "text/html", xRobotsTag: null, html, truncated: false },
    O,
  );
}

function crawlOf(unit: string): CrawlResult {
  return {
    startUrl: `${O}/`,
    origin: O,
    pages: [hugePage("/", unit, ["/a", "/b"]), hugePage("/a", unit, ["/", "/b"]), hugePage("/b", unit, ["/"])],
    robotsTxt: { found: true, raw: null, blocksAll: false, blockedAiCrawlers: [] },
    sitemap: { found: true, urls: [], errors: [] },
    llmsTxt: { found: false },
    skipped: [],
    blocked: false,
    httpsRedirect: true,
    stats: { fetches: 0, notModified: 0, bytes: 0 },
    validators: new Map(),
    reused: new Set(),
  };
}

const outputs = (sys: string): [string, unknown] =>
  sys.includes("classify what kind")
    ? ["businessType", { type: "saas", confidence: 0.9, summary: "s" }]
    : sys.includes("content quality reviewer")
      ? ["contentQuality", { pages: [{ url: `${O}/`, score: 80, eeat: { experience: 1, expertise: 1, authority: 1, trust: 1 }, issues: [] }] }]
      : sys.includes("cited by AI search")
        ? ["aiReadiness", { pages: [{ url: `${O}/`, score: 60, answerFirst: true, hasFaq: false, issues: [] }] }]
        : ["actionPlan", { items: [] }];

/**
 * Charges like a pessimistic tokenizer (1 token per non-ASCII char, 3 ASCII chars per token)
 * and always uses the whole output cap. Records each call's estimate for the bound check.
 */
function chargingGenerate(seen: { step: string; estimate: number }[]): Generate {
  return vi.fn(async (opts: { system: string; prompt: string; maxOutputTokens: number }) => {
    const [step, output] = outputs(opts.system);
    seen.push({ step, estimate: estimateCallTokens(opts.system, opts.prompt, opts.maxOutputTokens) });
    return {
      output,
      usage: { inputTokens: estimateTokens(opts.system) + estimateTokens(opts.prompt), outputTokens: opts.maxOutputTokens },
    };
  }) as unknown as Generate;
}

async function seed(db: Db): Promise<string> {
  const [site] = await db.insert(sites).values({ accountId: "a1", url: O, domain: "example.com" }).returning();
  const [run] = await db.insert(runs).values({ siteId: site!.id, type: "audit", mode: "free", tokenBudget: FREE_TOKEN_BUDGET }).returning();
  return run!.id;
}

describe("free audit AI spend is bounded", () => {
  it.each([
    ["a CJK page with no spaces (200k chars)", "日本語のテキスト"],
    ["a page of giant ASCII words", "x".repeat(50_000) + " "],
  ])("%s: every step runs and total charged tokens stay within the run budget", async (_label, unit) => {
    const db = await createTestDb();
    const runId = await seed(db);
    const seen: { step: string; estimate: number }[] = [];
    const deps: AuditDeps = {
      db,
      crawl: vi.fn(async () => crawlOf(unit)),
      fetchCwv: vi.fn(async () => []),
      model: "m" as never,
      recorder: dbStepRecorder(db),
      pagespeedKey: null,
      now: () => new Date("2026-12-12T00:00:00Z"),
      generate: chargingGenerate(seen),
    };
    await executeAudit(runId, deps);

    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run!.status).toBe("succeeded");
    const steps = await db.select().from(runSteps).where(eq(runSteps.runId, runId));
    expect(steps.map((s) => s.status)).toEqual(["ok", "ok", "ok", "ok"]);
    expect(run!.tokensUsed).toBeGreaterThan(0);
    expect(run!.tokensUsed).toBeLessThanOrEqual(run!.tokenBudget);

    // Each real prompt's estimate stays under the derived per-step bound.
    const bounds = maxStepEstimates(FREE_SAMPLE_SIZE);
    for (const { step, estimate } of seen) expect(estimate).toBeLessThanOrEqual(bounds[step as keyof typeof bounds]);
  }, 90_000);

  it("the action plan prompt stays bounded with every finding code and huge messages", async () => {
    const { actionPlanPrompt, ACTION_PLAN_SYSTEM } = await import("@/lib/audit/prompts");
    const findings = Array.from({ length: 500 }, (_, i) => ({
      code: `CODE_${i % 60}`,
      category: "technical" as const,
      severity: "critical" as const,
      url: `${O}/${"語".repeat(5_000)}${i}`,
      message: "語".repeat(10_000),
      evidence: {},
    }));
    const prompt = actionPlanPrompt(findings, "saas");
    expect(estimateCallTokens(ACTION_PLAN_SYSTEM, prompt, 4_500)).toBeLessThanOrEqual(maxStepEstimates(FREE_SAMPLE_SIZE).actionPlan);
  });
});
