import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { generateText } from "ai";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getFreeTierConfig } from "@/lib/ai/providers";
import { dbStepRecorder } from "@/lib/ai/run-ai-step";
import { AuditRunError, RUN_FAILED_MESSAGE, executeAudit, failRunMisconfigured, markRunAbandoned, isRetryableError, isSupportedRunMode, type AuditDeps } from "@/lib/audit/pipeline";
import type { CwvResult } from "@/lib/audit/cwv";
import { crawlSite, type CrawlResult } from "@/lib/crawl/crawler";
import type { PageSnapshot } from "@/lib/crawl/types";
import type { Db } from "@/lib/db/client";
import { auditReports, pageSnapshots, runs, runSteps, sites } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";

type Generate = typeof generateText;
const O = "https://example.com";
const SECRET = "sk-test-secret-key-123456";

function page(path: string, links: string[] = []): PageSnapshot {
  return {
    url: `${O}${path}`,
    status: 200,
    redirectChain: [],
    contentType: "text/html",
    title: "A decent page title for testing",
    metaDescription: "A description that is long enough to be reasonable for a snippet in search results.",
    canonical: `${O}${path}`,
    robotsMeta: null,
    xRobotsTag: null,
    h1: ["Heading"],
    h2: ["Sub"],
    h3: [],
    wordCount: 600,
    textSample: "some text",
    internalLinks: links.map((l) => `${O}${l}`),
    externalLinks: [],
    images: [],
    jsonLd: [],
    hreflang: [],
    lang: "en",
    contentHash: path,
    isHttps: true,
    mixedContent: [],
    truncated: false,
  };
}

function crawlResult(over: Partial<CrawlResult> = {}): CrawlResult {
  return {
    startUrl: `${O}/`,
    origin: O,
    pages: [page("/", ["/a"]), page("/a", ["/"])],
    robotsTxt: { found: true, raw: null, blocksAll: false, blockedAiCrawlers: [] },
    sitemap: { found: true, urls: [`${O}/`], errors: [] },
    llmsTxt: { found: false },
    skipped: [],
    blocked: false,
    httpsRedirect: true,
    stats: { fetches: 0, notModified: 0, bytes: 0 },
    validators: new Map(),
    reused: new Set(),
    ...over,
  };
}

const outputs: Record<string, unknown> = {
  business_type: { type: "saas", confidence: 0.9, summary: "s" },
  content_quality: {
    pages: [{ url: `${O}/`, score: 80, eeat: { experience: 1, expertise: 1, authority: 1, trust: 1 }, issues: [] }],
  },
  ai_readiness: { pages: [{ url: `${O}/`, score: 60, answerFirst: true, hasFaq: false, issues: [] }] },
  action_plan: { items: [] },
};

function fakeGenerate(urlPrefix = O): Generate {
  return vi.fn(async (opts: { system?: string }) => {
    const sys = opts.system ?? "";
    const name = sys.includes("classify what kind")
      ? "business_type"
      : sys.includes("content quality reviewer")
        ? "content_quality"
        : sys.includes("cited by AI search")
          ? "ai_readiness"
          : "action_plan";
    const output = JSON.parse(JSON.stringify(outputs[name]).split(O).join(urlPrefix));
    return { output, usage: { inputTokens: 100, outputTokens: 50 } };
  }) as unknown as Generate;
}

const measured = (url: string): CwvResult => ({
  url,
  status: "measured",
  performanceScore: 90,
  lcpMs: 1800,
  inpMs: 100,
  cls: 0.02,
  source: "lab",
});

async function seed(db: Db, mode: "free" | "beta" | "paid" = "free", tokenBudget = 100_000) {
  const [site] = await db.insert(sites).values({ accountId: "a1", url: O, domain: "example.com" }).returning();
  const [run] = await db
    .insert(runs)
    .values({ siteId: site!.id, type: "audit", mode, tokenBudget })
    .returning();
  return run!.id;
}

function makeDeps(db: Db, over: Partial<AuditDeps> = {}): AuditDeps {
  return {
    db,
    crawl: vi.fn(async () => crawlResult()),
    fetchCwv: vi.fn(async (urls: string[]) => urls.map(measured)),
    model: "m" as never,
    recorder: dbStepRecorder(db),
    pagespeedKey: "psi-key",
    now: () => new Date("2026-12-12T00:00:00Z"),
    generate: fakeGenerate(),
    ...over,
  };
}

describe("executeAudit onStage", () => {
  it("reports crawling, checking, speed, ai_review, scoring in order on a normal run", async () => {
    const db = await createTestDb();
    const runId = await seed(db);
    const stages: string[] = [];
    await executeAudit(runId, makeDeps(db, { onStage: (s) => void stages.push(s) }));
    expect(stages).toEqual(["crawling", "checking", "speed", "ai_review", "scoring"]);
  });

  it("skips speed when PageSpeed is not configured", async () => {
    const db = await createTestDb();
    const runId = await seed(db);
    const stages: string[] = [];
    await executeAudit(runId, makeDeps(db, { pagespeedKey: null, onStage: (s) => void stages.push(s) }));
    expect(stages).toEqual(["crawling", "checking", "ai_review", "scoring"]);
  });

  it("goes crawling then scoring when there is no evidence", async () => {
    const db = await createTestDb();
    const runId = await seed(db);
    const stages: string[] = [];
    const deps = makeDeps(db, {
      crawl: vi.fn(async () => crawlResult({ blocked: true, pages: [{ ...page("/"), status: 403 }] })),
      onStage: (s) => void stages.push(s),
    });
    await executeAudit(runId, deps);
    expect(stages).toEqual(["crawling", "scoring"]);
  });

  it("a throwing (sync or async) onStage never fails the run", async () => {
    for (const onStage of [
      () => {
        throw new Error("boom");
      },
      async () => {
        throw new Error("boom");
      },
    ]) {
      const db = await createTestDb();
      const runId = await seed(db);
      await executeAudit(runId, makeDeps(db, { onStage }));
      const [run] = await db.select().from(runs).where(eq(runs.id, runId));
      expect(run!.status).toBe("succeeded");
    }
  });
});

describe("executeAudit", () => {
  it("happy path writes report with score and succeeded status", async () => {
    const db = await createTestDb();
    const runId = await seed(db);
    await executeAudit(runId, makeDeps(db));

    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run!.status).toBe("succeeded");
    expect(run!.finishedAt).not.toBeNull();
    expect(run!.error).toBeNull();
    const [report] = await db.select().from(auditReports).where(eq(auditReports.runId, runId));
    expect(report!.score).toBeTypeOf("number");
    expect(report!.businessType).toBe("saas");
    const cats = report!.categoryScores as Record<string, number | null>;
    expect(cats.performance).toBe(95); // (100 deterministic + 90 PageSpeed) / 2
    expect(cats.technical).toBeTypeOf("number");
    const snaps = await db.select().from(pageSnapshots).where(eq(pageSnapshots.runId, runId));
    expect(snaps).toHaveLength(2);
  });

  it("performance not measured without PageSpeed key; others still scored", async () => {
    const db = await createTestDb();
    const runId = await seed(db);
    const deps = makeDeps(db, { pagespeedKey: null });
    await executeAudit(runId, deps);
    expect(deps.fetchCwv).not.toHaveBeenCalled();
    const [report] = await db.select().from(auditReports).where(eq(auditReports.runId, runId));
    expect((report!.categoryScores as Record<string, unknown>).performance).toBeNull();
    expect(report!.notMeasured).toEqual([{ category: "performance", reason: "PageSpeed not configured" }]);
    expect(report!.partial).toBe(true);
    expect(report!.score).toBeTypeOf("number");
  });

  it("CWV that measures nothing is null with its own reason", async () => {
    const db = await createTestDb();
    const runId = await seed(db);
    const deps = makeDeps(db, {
      fetchCwv: vi.fn(async (urls: string[]) =>
        urls.map((url) => ({ url, status: "not_measured", reason: "x" }) as CwvResult),
      ),
    });
    await executeAudit(runId, deps);
    const [report] = await db.select().from(auditReports).where(eq(auditReports.runId, runId));
    expect(report!.notMeasured).toEqual([{ category: "performance", reason: "PageSpeed could not measure any page" }]);
  });

  it("blocked site → score null, notMeasured explains block, zero AI calls", async () => {
    const db = await createTestDb();
    const runId = await seed(db);
    const generate = fakeGenerate();
    const deps = makeDeps(db, {
      crawl: vi.fn(async () => crawlResult({ blocked: true, pages: [{ ...page("/"), status: 403 }] })),
      generate,
    });
    await executeAudit(runId, deps);

    expect(generate).not.toHaveBeenCalled();
    expect(deps.fetchCwv).not.toHaveBeenCalled();
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run!.status).toBe("succeeded");
    expect(run!.tokensUsed).toBe(0);
    const [report] = await db.select().from(auditReports).where(eq(auditReports.runId, runId));
    expect(report!.score).toBeNull();
    expect(report!.partial).toBe(true);
    const nm = report!.notMeasured as { category: string; reason: string }[];
    expect(nm).toHaveLength(7);
    expect(nm.every((n) => n.reason === "Crawl blocked by the site (bot protection or access denied)")).toBe(true);
    expect(Object.values(report!.categoryScores as Record<string, unknown>).every((v) => v === null)).toBe(true);
    expect(await db.select().from(runSteps).where(eq(runSteps.runId, runId))).toHaveLength(0);
  });

  it("robots.txt disallowing HUIbot → every category carries the robots reason, not 'no pages'", async () => {
    const db = await createTestDb();
    const runId = await seed(db);
    const robotsTxt = { found: true, raw: "User-agent: *\nDisallow: /", blocksAll: true, blockedAiCrawlers: [] };
    const deps = makeDeps(db, {
      crawl: vi.fn(async () => crawlResult({ robotsTxt, pages: [], skipped: [{ url: `${O}/`, reason: "robots" }] })),
    });
    await executeAudit(runId, deps);
    const [report] = await db.select().from(auditReports).where(eq(auditReports.runId, runId));
    const nm = report!.notMeasured as { reason: string }[];
    expect(nm).toHaveLength(7);
    expect(nm.every((n) => n.reason === "robots.txt blocks HUIbot from this site")).toBe(true);
  });

  it("crash mid-run → failed with sanitized error and no secret in error column", async () => {
    const db = await createTestDb();
    const runId = await seed(db);
    const deps = makeDeps(db, {
      crawl: vi.fn(async () => {
        throw new Error(`provider rejected key ${SECRET} and AIzaSyFAKEKEY123`);
      }),
      secrets: [SECRET],
    });
    await expect(executeAudit(runId, deps)).rejects.toBeInstanceOf(AuditRunError);

    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run!.status).toBe("failed");
    // R21: the user sees fixed copy; the sanitized raw error stays server-side.
    expect(run!.error).toBe(RUN_FAILED_MESSAGE);
    expect(run!.internalError).toContain("[redacted]");
    expect(run!.internalError).not.toContain(SECRET);
    expect(run!.internalError).not.toContain("AIza");
    expect(await db.select().from(auditReports)).toHaveLength(0);
  });

  it("a failing write leaves no partial report and a retry by the same claimer re-runs cleanly", async () => {
    const db = await createTestDb();
    const runId = await seed(db);
    // now() is first used at claim time; make it throw (retryably) inside the persist transaction.
    let calls = 0;
    const bad = makeDeps(db, {
      claimId: "t1",
      isFinalAttempt: false,
      now: () => {
        if (++calls >= 2) throw Object.assign(new Error("net down"), { code: "ECONNRESET" });
        return new Date("2026-12-12T00:00:00Z");
      },
    });
    await expect(executeAudit(runId, bad)).rejects.toBeInstanceOf(AuditRunError);
    expect(await db.select().from(auditReports)).toHaveLength(0);
    expect(await db.select().from(pageSnapshots)).toHaveLength(0);

    await executeAudit(runId, makeDeps(db, { claimId: "t1" }));
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run!.status).toBe("succeeded");
    expect(run!.error).toBeNull();
    expect(await db.select().from(auditReports)).toHaveLength(1);
  });

  it("retryable error on a non-final attempt leaves the run running; on the final attempt it is failed", async () => {
    const db = await createTestDb();
    const boom = () => Promise.reject(Object.assign(new Error("upstream 503"), { statusCode: 503 }));
    const r1 = await seed(db);
    await expect(executeAudit(r1, makeDeps(db, { crawl: boom as never, isFinalAttempt: false }))).rejects.toMatchObject({ retryable: true });
    const [mid] = await db.select().from(runs).where(eq(runs.id, r1));
    expect(mid!.status).toBe("running");
    expect(mid!.finishedAt).toBeNull();
    expect(mid!.error).toBeNull();
    expect(mid!.internalError).toContain("upstream 503");

    const r2 = await seed(db);
    await expect(executeAudit(r2, makeDeps(db, { crawl: boom as never, isFinalAttempt: true }))).rejects.toBeInstanceOf(AuditRunError);
    const [fin] = await db.select().from(runs).where(eq(runs.id, r2));
    expect(fin!.status).toBe("failed");
    expect(fin!.finishedAt).not.toBeNull();
  });

  it("non-retryable error fails immediately even on a non-final attempt", async () => {
    const db = await createTestDb();
    const runId = await seed(db);
    const deps = makeDeps(db, { crawl: (() => Promise.reject(new Error("bad input"))) as never, isFinalAttempt: false });
    await expect(executeAudit(runId, deps)).rejects.toMatchObject({ retryable: false });
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run!.status).toBe("failed");
  });

  it("a second executeAudit on a succeeded run does no work and leaves it succeeded", async () => {
    const db = await createTestDb();
    const runId = await seed(db);
    await executeAudit(runId, makeDeps(db));
    const again = makeDeps(db, { claimId: "other" });
    await executeAudit(runId, again);
    expect(again.crawl).not.toHaveBeenCalled();
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run!.status).toBe("succeeded");
    expect(await db.select().from(auditReports)).toHaveLength(1);
  });

  it("two different claimers: only the first proceeds", async () => {
    const db = await createTestDb();
    const runId = await seed(db);
    const a = makeDeps(db, { claimId: "A" });
    const b = makeDeps(db, { claimId: "B", crawl: vi.fn(async () => { throw new Error("must not run"); }) });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = makeDeps(db, {
      claimId: "A",
      crawl: vi.fn(async () => {
        await gate;
        return crawlResult();
      }),
    });
    const first = executeAudit(runId, slow);
    await vi.waitFor(async () => {
      const [r] = await db.select().from(runs).where(eq(runs.id, runId));
      expect(r!.claimedBy).toBe("A");
    });
    await executeAudit(runId, b); // loser: returns without work, without failing the run
    expect(b.crawl).not.toHaveBeenCalled();
    release();
    await first;
    expect(a.crawl).not.toHaveBeenCalled();
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run!.status).toBe("succeeded");
  });

  it("a failure update never overwrites a succeeded run", async () => {
    const db = await createTestDb();
    const runId = await seed(db);
    await executeAudit(runId, makeDeps(db, { claimId: "A" }));
    await failRunMisconfigured(db, runId, () => new Date());
    await markRunAbandoned(db, runId);
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run!.status).toBe("succeeded");
    expect(run!.error).toBeNull();
  });

  it("markRunAbandoned fails a running run with a fixed message", async () => {
    const db = await createTestDb();
    const runId = await seed(db);
    await db.update(runs).set({ status: "running" }).where(eq(runs.id, runId));
    await markRunAbandoned(db, runId, () => new Date("2026-12-12T01:00:00Z"));
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run!.status).toBe("failed");
    expect(run!.error).toBe("Audit did not complete");
    expect(run!.finishedAt).not.toBeNull();
  });

  it("free run crawls with maxPages 25; paid with 100", async () => {
    const db = await createTestDb();
    const free = makeDeps(db);
    await executeAudit(await seed(db, "free"), free);
    expect(free.crawl).toHaveBeenCalledWith(O, expect.objectContaining({ maxPages: 25 }));
    const paid = makeDeps(db);
    await executeAudit(await seed(db, "paid"), paid);
    expect(paid.crawl).toHaveBeenCalledWith(O, expect.objectContaining({ maxPages: 100 }));
  });

  it("beta run crawls 100 pages like paid; the worker accepts free, beta and paid", async () => {
    const db = await createTestDb();
    const beta = makeDeps(db);
    await executeAudit(await seed(db, "beta"), beta);
    expect(beta.crawl).toHaveBeenCalledWith(O, expect.objectContaining({ maxPages: 100 }));
    expect(isSupportedRunMode("free")).toBe(true);
    expect(isSupportedRunMode("beta")).toBe(true);
    expect(isSupportedRunMode("paid")).toBe(true);
    expect(isSupportedRunMode("other")).toBe(false);
  });

  it("tokensUsed on run equals sum of step tokens", async () => {
    const db = await createTestDb();
    const runId = await seed(db);
    await executeAudit(runId, makeDeps(db));
    const steps = await db.select().from(runSteps).where(eq(runSteps.runId, runId));
    expect(steps.length).toBeGreaterThan(0);
    const sum = steps.reduce((s, r) => s + r.inputTokens + r.outputTokens, 0);
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(sum).toBeGreaterThan(0);
    expect(run!.tokensUsed).toBe(sum);
  });

  it("tiny token budget skips AI steps instead of spending", async () => {
    const db = await createTestDb();
    const runId = await seed(db, "free", 10);
    const generate = fakeGenerate();
    await executeAudit(runId, makeDeps(db, { generate }));
    expect(generate).not.toHaveBeenCalled();
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run!.tokensUsed).toBe(0);
    expect(run!.status).toBe("succeeded");
  });
});

describe("AI step gaps (R10)", () => {
  const failing = (which: string): Generate => {
    const inner = fakeGenerate();
    return vi.fn(async (opts: { system?: string }) => {
      if ((opts.system ?? "").includes(which)) throw new Error("provider down");
      return (inner as unknown as (o: unknown) => Promise<unknown>)(opts);
    }) as unknown as Generate;
  };

  it("failed content step: deterministic score kept, partial entry, report partial", async () => {
    const db = await createTestDb();
    const runId = await seed(db);
    await executeAudit(runId, makeDeps(db, { generate: failing("content quality reviewer") }));
    const [report] = await db.select().from(auditReports).where(eq(auditReports.runId, runId));
    const cats = report!.categoryScores as Record<string, number | null>;
    expect(cats.content).toBeTypeOf("number");
    expect(report!.notMeasured).toContainEqual({
      category: "content",
      reason: "AI review failed \u2014 content quality not assessed",
      partial: true,
    });
    expect(report!.partial).toBe(true);
  });

  it("budget-skipped AI steps are reported as skipped", async () => {
    const db = await createTestDb();
    const runId = await seed(db, "free", 10);
    await executeAudit(runId, makeDeps(db));
    const [report] = await db.select().from(auditReports).where(eq(auditReports.runId, runId));
    const nm = report!.notMeasured as { category: string; reason: string }[];
    expect(nm.find((n) => n.category === "aiReadiness")!.reason).toBe(
      "AI review skipped: token budget reached \u2014 AI citation readiness not assessed",
    );
    expect(report!.partial).toBe(true);
  });
});

describe("misconfiguration (R11)", () => {
  it("config error is non-retryable and run is marked failed with a fixed message", async () => {
    const db = await createTestDb();
    const runId = await seed(db);
    let err: unknown;
    try {
      getFreeTierConfig({ HUI_FREE_PROVIDER: "bogus-sk-secret" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect(isRetryableError(err)).toBe(false);
    await failRunMisconfigured(db, runId, () => new Date());
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run!.status).toBe("failed");
    expect(run!.error).toBe("Audit service misconfigured");
  });
});

describe("isRetryableError", () => {
  it("classifies provider and network errors", () => {
    expect(isRetryableError({ statusCode: 429 })).toBe(true);
    expect(isRetryableError({ statusCode: 503 })).toBe(true);
    expect(isRetryableError({ status: 400 })).toBe(false);
    expect(isRetryableError({ code: "ECONNRESET" })).toBe(true);
    expect(isRetryableError(new TypeError("fetch failed"))).toBe(true);
    expect(isRetryableError(Object.assign(new Error("t"), { name: "TimeoutError" }))).toBe(true);
    expect(isRetryableError(new Error("bad config"))).toBe(false);
    expect(isRetryableError("x")).toBe(false);
  });
});

describe("executeAudit with real crawlSite against a local server", () => {
  let server: Server;
  let base: string;
  // The crawler rejects IP/local hostnames, so it sees a public-looking host that fetchImpl maps to the local server.
  const FAKE = "http://test-site.example.com";
  const html = (title: string, links: string) =>
    `<!doctype html><html lang="en"><head><title>${title}</title><meta name="description" content="Desc for ${title}"></head>` +
    `<body><h1>${title}</h1><p>${"word ".repeat(300)}</p>${links}</body></html>`;

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === "/") {
        res.setHeader("content-type", "text/html");
        res.end(html("Home page title here", '<a href="/about">About</a>'));
      } else if (req.url === "/about") {
        res.setHeader("content-type", "text/html");
        res.end(html("About page title here", '<a href="/">Home</a>'));
      } else {
        res.statusCode = 404;
        res.end("nope");
      }
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("crawls, checks, and persists a report", async () => {
    const db = await createTestDb();
    const [site] = await db.insert(sites).values({ accountId: "a1", url: `${FAKE}/`, domain: "test-site.example.com" }).returning();
    const [run] = await db
      .insert(runs)
      .values({ siteId: site!.id, type: "audit", mode: "free", tokenBudget: 100_000 })
      .returning();
    const deps = makeDeps(db, {
      // safeFetch blocks private addresses, so the test crawls with plain fetch.
      crawl: (url, opts) => crawlSite(url, { ...opts, delayMs: 0, fetchImpl: (u, init) => fetch(u.replace(FAKE, base), init) }),
      generate: fakeGenerate(FAKE),
    });
    await executeAudit(run!.id, deps);

    const [after] = await db.select().from(runs).where(eq(runs.id, run!.id));
    expect(after!.status).toBe("succeeded");
    const [report] = await db.select().from(auditReports).where(eq(auditReports.runId, run!.id));
    expect(report).toBeDefined();
    expect(report!.score).toBeTypeOf("number");
    const snaps = await db.select().from(pageSnapshots).where(eq(pageSnapshots.runId, run!.id));
    expect(snaps.map((s) => s.url).sort()).toEqual([`${FAKE}/`, `${FAKE}/about`]);
  });
});
