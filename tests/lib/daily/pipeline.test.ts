import { randomBytes, randomUUID } from "node:crypto";
import { generateText, streamText } from "ai";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { AuditRunError, ROBOTS_BLOCKED_REASON } from "@/lib/audit/pipeline";
import type { CwvResult } from "@/lib/audit/cwv";
import type { CrawlResult } from "@/lib/crawl/crawler";
import type { PageSnapshot } from "@/lib/crawl/types";
import { encryptSecret } from "@/lib/crypto/secrets";
import type { Db } from "@/lib/db/client";
import {
  articleTopics,
  articles,
  auditReports,
  changeItems,
  dailyReadouts,
  gscConnections,
  gscDailyTotals,
  gscWindows,
  pageChanges,
  pageState,
  runs,
  sites,
} from "@/lib/db/schema";
import { DAILY_RUN_FAILED_MESSAGE, DAILY_RUN_PAUSED_MESSAGE, executeDailyRun, isFullCrawlDay, type DailyDeps } from "@/lib/daily/pipeline";
import type { DailyReadout } from "@/lib/daily/readout-types";
import { GscRevokedError, type GscData } from "@/lib/gsc/client";
import { createTestDb } from "../../helpers/db";

// Any AI call in the daily run would go through the `ai` package: spy on it.
vi.mock("ai", async (orig) => ({
  ...(await orig<typeof import("ai")>()),
  generateText: vi.fn(),
  streamText: vi.fn(),
}));

const O = "https://example.com";
const REFRESH_TOKEN = "1//refresh-token-secret";

function page(path: string, over: Partial<PageSnapshot> = {}): PageSnapshot {
  return {
    url: `${O}${path}`,
    status: 200,
    redirectChain: [],
    contentType: "text/html",
    title: `A decent page title for ${path}`,
    metaDescription: `A description of ${path} that is long enough to be reasonable for a snippet in search results.`,
    canonical: `${O}${path}`,
    robotsMeta: null,
    xRobotsTag: null,
    h1: ["Heading"],
    h2: ["Sub"],
    h3: [],
    wordCount: 600,
    textSample: "some text",
    internalLinks: [`${O}/`],
    externalLinks: [],
    images: [],
    jsonLd: [],
    hreflang: [],
    lang: "en",
    contentHash: `hash${path}`,
    isHttps: true,
    mixedContent: [],
    truncated: false,
    ...over,
  };
}

function crawlOf(pages: PageSnapshot[], over: Partial<CrawlResult> = {}): CrawlResult {
  return {
    startUrl: `${O}/`,
    origin: O,
    pages,
    robotsTxt: { found: true, raw: null, blocksAll: false, blockedAiCrawlers: [] },
    sitemap: { found: true, urls: pages.map((p) => p.url), errors: [] },
    llmsTxt: { found: false },
    skipped: [],
    blocked: false,
    httpsRedirect: true,
    stats: { fetches: pages.length, notModified: 0, bytes: 1000 },
    validators: new Map(pages.map((p) => [p.url, { etag: `"${p.contentHash}"`, lastModified: null }])),
    reused: new Set(),
    ...over,
  };
}

const PAGES = [page("/"), page("/a")];
const measured = (url: string): CwvResult => ({ url, status: "measured", performanceScore: 90, lcpMs: 1800, inpMs: 100, cls: 0.02, source: "lab" });
const NOW = new Date("2026-12-13T06:00:00Z");

/** A local date on or after 2026-12-14 that is (or is not) this site's full-crawl day. */
function dayFor(siteId: string, full: boolean, after = "2026-12-13"): string {
  for (let i = 1; i <= 14; i++) {
    const d = new Date(Date.parse(`${after}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10);
    if (isFullCrawlDay(siteId, d) === full) return d;
  }
  throw new Error("no day found");
}

async function seedSite(db: Db) {
  const [site] = await db
    .insert(sites)
    .values({ accountId: "acct_1", url: O, domain: "example.com", dailyEnabled: true, dailyFailureNotifiedAt: new Date("2026-12-01T00:00:00Z") })
    .returning();
  return site!.id;
}

async function newRun(db: Db, siteId: string, localDate: string) {
  const [run] = await db.insert(runs).values({ siteId, type: "daily", mode: "paid", tokenBudget: 0, localDate }).returning();
  return run!.id;
}

function makeDeps(db: Db, over: Partial<DailyDeps> = {}): DailyDeps {
  return {
    db,
    crawl: vi.fn(async () => crawlOf(PAGES)),
    fetchCwv: vi.fn(async (urls: string[]) => urls.map(measured)),
    gsc: {
      refresh: vi.fn(async () => "access-token"),
      fetch: vi.fn(async () => {
        throw new Error("not expected");
      }),
    },
    pagespeedKey: "psi-key",
    now: () => NOW,
    ...over,
  };
}

async function readout(db: Db, runId: string): Promise<DailyReadout> {
  const [row] = await db.select().from(dailyReadouts).where(eq(dailyReadouts.runId, runId));
  return row!.data as DailyReadout;
}

async function getRun(db: Db, runId: string) {
  const [run] = await db.select().from(runs).where(eq(runs.id, runId));
  return run!;
}

describe("isFullCrawlDay", () => {
  it("isFullCrawlDay spreads 700 random site ids roughly evenly (each weekday 60–140)", () => {
    const counts = new Array(7).fill(0) as number[];
    // 2026-12-13 is a Sunday: the next 7 days cover each weekday once.
    for (let i = 0; i < 700; i++) {
      const id = randomUUID();
      const days = [0, 1, 2, 3, 4, 5, 6].filter((k) => {
        const d = new Date(Date.parse("2026-12-13T00:00:00Z") + k * 86_400_000).toISOString().slice(0, 10);
        return isFullCrawlDay(id, d);
      });
      expect(days).toHaveLength(1);
      counts[days[0]!] += 1;
    }
    for (const c of counts) {
      expect(c).toBeGreaterThanOrEqual(60);
      expect(c).toBeLessThanOrEqual(140);
    }
  });

  it("is stable for a site and repeats weekly", () => {
    const id = randomUUID();
    const d = dayFor(id, true);
    const nextWeek = new Date(Date.parse(`${d}T00:00:00Z`) + 7 * 86_400_000).toISOString().slice(0, 10);
    expect(isFullCrawlDay(id, d)).toBe(true);
    expect(isFullCrawlDay(id, nextWeek)).toBe(true);
  });
});

describe("executeDailyRun", () => {
  let db: Db;
  let siteId: string;

  beforeEach(async () => {
    vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
    vi.stubEnv("GSC_GOOGLE_CLIENT_ID", "cid");
    vi.stubEnv("GSC_GOOGLE_CLIENT_SECRET", "client-secret-value");
    vi.mocked(generateText).mockClear();
    vi.mocked(streamText).mockClear();
    db = await createTestDb();
    siteId = await seedSite(db);
  });

  async function baseline() {
    const runId = await newRun(db, siteId, dayFor(siteId, false, "2026-12-01"));
    await executeDailyRun(runId, makeDeps(db));
    return runId;
  }

  it("first run is a full baseline and writes page_state, no changes", async () => {
    // A non-full weekday: the run is still full because there is no page state yet.
    const runId = await newRun(db, siteId, dayFor(siteId, false));
    const deps = makeDeps(db);
    await executeDailyRun(runId, deps);

    expect(deps.crawl).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deps.crawl).mock.calls[0]![0]).toBe(O);
    expect(vi.mocked(deps.crawl).mock.calls[0]![1]).toMatchObject({ conditional: false, maxPages: 100 });

    const run = await getRun(db, runId);
    expect(run.status).toBe("succeeded");
    expect(run.full).toBe(true);
    expect(run.usage).toEqual({ fetches: 2, notModified: 0, bytes: 1000, gscCalls: 0, psiCalls: 2, emails: 0, durationMs: 0 });

    const state = await db.select().from(pageState).where(eq(pageState.siteId, siteId));
    expect(state.map((r) => r.url).sort()).toEqual([`${O}/`, `${O}/a`]);
    expect(await db.select().from(pageChanges)).toHaveLength(0);

    const r = await readout(db, runId);
    expect(r.baseline).toBe(true);
    expect(r.full).toBe(true);
    expect(r.localDate).toBe(run.localDate);
    expect(r.changes).toEqual([]);
    expect(r.regressions).toEqual([]);
    expect(r.checks.newFindings).toEqual([]);
    expect(r.checks.resolvedCodes).toEqual([]);
    expect(r.gsc).toBeNull();
    expect(r.gscNotMeasured).toBe("Search Console is not connected");

    const [site] = await db.select().from(sites).where(eq(sites.id, siteId));
    expect(site!.lastDailySuccessAt).toEqual(NOW);
    expect(site!.dailyFailureNotifiedAt).toBeNull();
  });

  it("incremental day sends conditional crawl and writes only changed rows", async () => {
    await baseline();
    const runId = await newRun(db, siteId, dayFor(siteId, false));
    const today = crawlOf([page("/"), page("/a", { title: "", contentHash: "hash/a" })], {
      reused: new Set([`${O}/`]),
      stats: { fetches: 2, notModified: 1, bytes: 400 },
      validators: new Map([[`${O}/a`, { etag: '"v2"', lastModified: null }]]),
    });
    const deps = makeDeps(db, { crawl: vi.fn(async () => today) });
    await executeDailyRun(runId, deps);

    const opts = vi.mocked(deps.crawl).mock.calls[0]![1];
    expect(opts.conditional).toBe(true);
    expect(opts.maxPages).toBe(100);
    expect([...(opts.previous?.keys() ?? [])].sort()).toEqual([`${O}/`, `${O}/a`]);

    const changes = await db.select().from(pageChanges).where(eq(pageChanges.runId, runId));
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ url: `${O}/a`, kind: "title_changed", regression: true, siteId });

    const state = await db.select().from(pageState).where(eq(pageState.url, `${O}/a`));
    expect(state[0]!.snapshot.title).toBe("");
    expect(state[0]!.etag).toBe('"v2"');

    const run = await getRun(db, runId);
    expect(run.full).toBe(false);
    expect(run.usage).toMatchObject({ fetches: 2, notModified: 1, bytes: 400, psiCalls: 0 });
    const r = await readout(db, runId);
    expect(r.baseline).toBe(false);
    expect(r.full).toBe(false);
    expect(r.changes).toHaveLength(1);
    expect(r.regressions).toHaveLength(1);
  });

  it("lists the items HUI applied automatically since the previous readout", async () => {
    await baseline();
    const hour = 3_600_000;
    const target = (path: string) => ({ url: `${O}${path}`, objectType: "post" as const, objectId: 1 });
    const base = { siteId, reason: "r", proposedValue: "v", mode: "wordpress" as const };
    const [fresh] = await db
      .insert(changeItems)
      .values([
        { ...base, type: "canonical", target: target("/a"), targetKey: "k1", status: "applied", auto: true, appliedAt: new Date(NOW.getTime() + hour) },
        { ...base, type: "seo_title", target: target("/b"), targetKey: "k2", status: "applied", auto: true, appliedAt: new Date(NOW.getTime() - hour) },
        { ...base, type: "seo_title", target: target("/c"), targetKey: "k3", status: "applied", auto: false, appliedAt: new Date(NOW.getTime() + hour) },
        { ...base, type: "image_alt", target: target("/d"), targetKey: "k4", status: "rolled_back", auto: true, appliedAt: new Date(NOW.getTime() + hour) },
      ])
      .returning();
    const runId = await newRun(db, siteId, dayFor(siteId, false));
    await executeDailyRun(runId, makeDeps(db, { now: () => new Date(NOW.getTime() + 2 * hour) }));
    expect((await readout(db, runId)).autoApplied).toEqual([{ id: fresh!.id, type: "canonical", url: `${O}/a` }]);
  });

  it("lists articles that became ready since the previous readout", async () => {
    await baseline();
    const hour = 3_600_000;
    const mk = async (n: number, status: "ready" | "failed", at: Date, title: string | null) => {
      const [t] = await db.insert(articleTopics).values({ siteId, title: `T${n}`, targetQuery: `q${n}`, queryKey: `q${n}`, intent: "informational", source: "manual", status: "accepted" }).returning();
      const [a] = await db.insert(articles).values({ siteId, topicId: t.id, status, title, updatedAt: at }).returning();
      return a.id;
    };
    const fresh = await mk(1, "ready", new Date(NOW.getTime() + hour), "Fresh one");
    await mk(2, "ready", new Date(NOW.getTime() - hour), "Old one");
    await mk(3, "failed", new Date(NOW.getTime() + hour), "Failed one");
    const runId = await newRun(db, siteId, dayFor(siteId, false));
    await executeDailyRun(runId, makeDeps(db, { now: () => new Date(NOW.getTime() + 2 * hour) }));
    expect((await readout(db, runId)).articlesReady).toEqual([{ id: fresh, title: "Fresh one" }]);
  });

  it("leaves articlesReady out when none became ready", async () => {
    const runId = await baseline();
    expect((await readout(db, runId)).articlesReady).toBeUndefined();
  });

  it("leaves autoApplied out when nothing was applied automatically", async () => {
    const runId = await baseline();
    expect((await readout(db, runId)).autoApplied).toBeUndefined();
  });

  it("new and resolved findings diff against the previous readout's keys", async () => {
    await baseline();
    const runId = await newRun(db, siteId, dayFor(siteId, false));
    // /a loses its meta description (new finding); nothing else changes.
    const deps = makeDeps(db, { crawl: vi.fn(async () => crawlOf([page("/"), page("/a", { metaDescription: null })])) });
    await executeDailyRun(runId, deps);
    const r = await readout(db, runId);
    expect(r.checks.newFindings.length).toBeGreaterThan(0);
    expect(r.checks.newFindings.every((f) => f.url === `${O}/a`)).toBe(true);
    expect(r.checks.resolvedCodes).toEqual([]);
    expect(r.checks.keys?.length).toBeGreaterThan(0);

    // The next day the description is back: those keys resolve.
    const next = await newRun(db, siteId, dayFor(siteId, false, (await getRun(db, runId)).localDate!));
    await executeDailyRun(next, makeDeps(db));
    const r2 = await readout(db, next);
    expect(r2.checks.newFindings).toEqual([]);
    expect(r2.checks.resolvedCodes.sort()).toEqual(r.checks.newFindings.map((f) => `${f.code}|${f.url}`).sort());
  });

  it("full day calls PSI once per page (max 5); incremental day calls it zero times", async () => {
    const many = ["/", "/a", "/b", "/c", "/d", "/e", "/f"].map((p) => page(p));
    const fullRun = await newRun(db, siteId, dayFor(siteId, false));
    const fullDeps = makeDeps(db, { crawl: vi.fn(async () => crawlOf(many)) });
    await executeDailyRun(fullRun, fullDeps);
    expect(fullDeps.fetchCwv).toHaveBeenCalledTimes(1);
    const urls = vi.mocked(fullDeps.fetchCwv).mock.calls[0]![0];
    expect(urls).toHaveLength(5);
    expect(urls[0]).toBe(`${O}/`);
    expect((await getRun(db, fullRun)).usage?.psiCalls).toBe(5);
    expect((await readout(db, fullRun)).score.categories.performance).toBe(95);

    const incRun = await newRun(db, siteId, dayFor(siteId, false, (await getRun(db, fullRun)).localDate!));
    const incDeps = makeDeps(db, { crawl: vi.fn(async () => crawlOf(many, { reused: new Set(many.map((p) => p.url)) })) });
    await executeDailyRun(incRun, incDeps);
    expect(incDeps.fetchCwv).not.toHaveBeenCalled();
    expect((await getRun(db, incRun)).usage?.psiCalls).toBe(0);
  });

  it("weekly full day re-crawls without conditional requests", async () => {
    await baseline();
    const runId = await newRun(db, siteId, dayFor(siteId, true));
    const deps = makeDeps(db);
    await executeDailyRun(runId, deps);
    expect(vi.mocked(deps.crawl).mock.calls[0]![1]).toMatchObject({ conditional: false });
    expect(deps.fetchCwv).toHaveBeenCalledTimes(1);
    const r = await readout(db, runId);
    expect(r.full).toBe(true);
    expect(r.baseline).toBe(false);
    expect((await getRun(db, runId)).full).toBe(true);
  });

  it("a site paused at run start is refused: run ends succeeded with a reason, nothing crawled, no AI, no retry", async () => {
    await db.update(sites).set({ pausedAt: new Date() }).where(eq(sites.id, siteId));
    const runId = await newRun(db, siteId, dayFor(siteId, false));
    const deps = makeDeps(db);
    const outcome = await executeDailyRun(runId, deps);
    expect(outcome).toBe("paused");
    expect(deps.crawl).not.toHaveBeenCalled();
    expect(generateText).not.toHaveBeenCalled();
    expect(streamText).not.toHaveBeenCalled();
    const run = await getRun(db, runId);
    expect(run.status).toBe("succeeded");
    expect(run.error).toBe(DAILY_RUN_PAUSED_MESSAGE);
    expect(run.claimedBy).toBeNull();
    const [site] = await db.select().from(sites).where(eq(sites.id, siteId));
    expect(site.lastDailySuccessAt).toBeNull();
  });

  it("an unpaused site still runs and reports done", async () => {
    const runId = await newRun(db, siteId, dayFor(siteId, false));
    expect(await executeDailyRun(runId, makeDeps(db))).toBe("done");
  });

  it("zero AI calls: DailyDeps has no model and tokensUsed stays 0", async () => {
    expectTypeOf<DailyDeps>().not.toHaveProperty("model");
    const runId = await newRun(db, siteId, dayFor(siteId, false));
    await executeDailyRun(runId, makeDeps(db));
    const run = await getRun(db, runId);
    expect(run.status).toBe("succeeded");
    expect(run.tokensUsed).toBe(0);
    expect(run.tokenBudget).toBe(0);
    expect(generateText).not.toHaveBeenCalled();
    expect(streamText).not.toHaveBeenCalled();
  });

  async function connectGsc(over: Partial<typeof gscConnections.$inferInsert> = {}) {
    await db.insert(gscConnections).values({
      siteId,
      accountId: "acct_1",
      googleEmail: "owner@example.com",
      property: "sc-domain:example.com",
      refreshTokenEnc: encryptSecret(REFRESH_TOKEN),
      ...over,
    });
  }

  const gscRow = (query: string, clicks: number, impressions = 200, position = 20) => ({
    query,
    page: `${O}/`,
    clicks,
    impressions,
    ctr: 0.01,
    position,
  });

  function gscData(over: Partial<GscData> = {}): GscData {
    return {
      totals: [
        { date: "2026-11-20", clicks: 5, impressions: 100, ctr: 0.05, position: 8 },
        { date: "2026-11-21", clicks: 7, impressions: 150, ctr: 0.05, position: 8 },
        // Outside both windows: not counted.
        { date: "2026-12-12", clicks: 1000, impressions: 1000, ctr: 0.05, position: 8 },
      ],
      current: [gscRow("blue widgets", 3, 200, 5), gscRow("zebra gizmo pricing", 1, 500, 30)],
      previous: [],
      windows: { current: { start: "2026-11-13", end: "2026-12-10" }, previous: { start: "2026-10-16", end: "2026-11-12" } },
      calls: 3,
      ...over,
    };
  }

  it("GSC: refreshes, fetches, saves and analyzes; headline from daily totals, previous null without totals", async () => {
    await connectGsc();
    const runId = await newRun(db, siteId, "2026-12-13");
    const fetch = vi.fn(async () => gscData());
    const deps = makeDeps(db, { gsc: { refresh: vi.fn(async () => "access-token"), fetch } });
    await executeDailyRun(runId, deps);

    expect(deps.gsc.refresh).toHaveBeenCalledWith({ refreshToken: REFRESH_TOKEN, clientId: "cid", clientSecret: "client-secret-value" });
    expect(fetch).toHaveBeenCalledWith({ accessToken: "access-token", property: "sc-domain:example.com", today: "2026-12-13", lastStoredDate: null });
    expect(await db.select().from(gscDailyTotals)).toHaveLength(3);
    expect(await db.select().from(gscWindows)).toHaveLength(2);

    const r = await readout(db, runId);
    expect(r.gscNotMeasured).toBeNull();
    expect(r.gsc?.hasData).toBe(true);
    expect(r.gsc?.clicks).toEqual({ current: 12, previous: null });
    expect(r.gsc?.impressions).toEqual({ current: 250, previous: null });
    expect(r.gsc?.contentGaps.map((g) => g.query)).toEqual(["zebra gizmo pricing"]);
    expect((await getRun(db, runId)).usage?.gscCalls).toBe(3);

    // The next run asks only for days after the last stored date; previous window totals now count.
    await db.insert(gscDailyTotals).values({ siteId, date: "2026-10-20", clicks: 4, impressions: 40, ctr: 0.1, position: 9 });
    const next = await newRun(db, siteId, "2026-12-14");
    const fetch2 = vi.fn(async () => gscData({ totals: [] }));
    await executeDailyRun(next, makeDeps(db, { gsc: { refresh: vi.fn(async () => "t"), fetch: fetch2 } }));
    expect(fetch2).toHaveBeenCalledWith(expect.objectContaining({ lastStoredDate: "2026-12-12" }));
    expect((await readout(db, next)).gsc?.clicks).toEqual({ current: 12, previous: 4 });
  });

  it("revoked GSC: run succeeds, gscNotMeasured set, connection status revoked", async () => {
    await connectGsc();
    const runId = await newRun(db, siteId, dayFor(siteId, false));
    const deps = makeDeps(db, {
      gsc: {
        refresh: vi.fn(async () => {
          throw new GscRevokedError();
        }),
        fetch: vi.fn(),
      },
    });
    await executeDailyRun(runId, deps);
    expect((await getRun(db, runId)).status).toBe("succeeded");
    const r = await readout(db, runId);
    expect(r.gsc).toBeNull();
    expect(r.gscNotMeasured).toBe("Search Console access was revoked");
    const [conn] = await db.select().from(gscConnections);
    expect(conn!.status).toBe("revoked");
    expect(deps.gsc.fetch).not.toHaveBeenCalled();
  });

  it("other GSC errors: run succeeds with Search Console unavailable, no secrets stored", async () => {
    await connectGsc();
    const runId = await newRun(db, siteId, dayFor(siteId, false));
    const deps = makeDeps(db, {
      gsc: {
        refresh: vi.fn(async () => "access-token"),
        fetch: vi.fn(async () => {
          throw new Error(`Search Console request failed: HTTP 500 for ${REFRESH_TOKEN} access-token`);
        }),
      },
    });
    await executeDailyRun(runId, deps);
    expect((await getRun(db, runId)).status).toBe("succeeded");
    expect((await readout(db, runId)).gscNotMeasured).toBe("Search Console was unavailable today");
    const [conn] = await db.select().from(gscConnections);
    expect(conn!.status).toBe("active");
    expect(conn!.lastError).not.toContain(REFRESH_TOKEN);
    expect(conn!.lastError).not.toContain("access-token");
  });

  it("GSC is skipped when the connection has no property or is already revoked", async () => {
    await connectGsc({ property: null });
    const runId = await newRun(db, siteId, dayFor(siteId, false));
    const deps = makeDeps(db);
    await executeDailyRun(runId, deps);
    expect(deps.gsc.refresh).not.toHaveBeenCalled();
    expect((await readout(db, runId)).gscNotMeasured).toBe("No Search Console property selected");

    await db.update(gscConnections).set({ property: "sc-domain:example.com", status: "revoked" });
    const next = await newRun(db, siteId, dayFor(siteId, false, (await getRun(db, runId)).localDate!));
    const deps2 = makeDeps(db);
    await executeDailyRun(next, deps2);
    expect(deps2.gsc.refresh).not.toHaveBeenCalled();
    expect((await readout(db, next)).gscNotMeasured).toBe("Search Console access was revoked");
  });

  it("GSC is not measured when no Google client is configured", async () => {
    vi.stubEnv("GSC_GOOGLE_CLIENT_ID", "");
    vi.stubEnv("GOOGLE_CLIENT_ID", "");
    await connectGsc();
    const runId = await newRun(db, siteId, dayFor(siteId, false));
    const deps = makeDeps(db);
    await executeDailyRun(runId, deps);
    expect(deps.gsc.refresh).not.toHaveBeenCalled();
    expect((await readout(db, runId)).gscNotMeasured).toBe("Search Console is not configured");
  });

  it("blocked crawl: succeeds, notMeasured says blocked, page_state untouched", async () => {
    await baseline();
    const before = await db.select().from(pageState);
    await connectGsc();
    const runId = await newRun(db, siteId, dayFor(siteId, true));
    const deps = makeDeps(db, {
      crawl: vi.fn(async () => crawlOf([page("/", { status: 403 })], { blocked: true, sitemap: { found: false, urls: [], errors: [] } })),
      gsc: { refresh: vi.fn(async () => "access-token"), fetch: vi.fn(async () => gscData()) },
    });
    await executeDailyRun(runId, deps);

    expect((await getRun(db, runId)).status).toBe("succeeded");
    expect(await db.select().from(pageState)).toEqual(before);
    expect(await db.select().from(pageChanges)).toHaveLength(0);
    expect(deps.fetchCwv).not.toHaveBeenCalled();
    const r = await readout(db, runId);
    expect(r.notMeasured).toContainEqual({ what: "Site checks", reason: "Crawl blocked by the site" });
    expect(r.changes).toEqual([]);
    expect(r.checks).toEqual({ newFindings: [], resolvedCodes: [], keys: null });
    expect(r.score.categories.technical).toBeNull();
    // R10: with no pages, content gaps are not computed from an empty page map.
    expect(r.gsc?.contentGaps).toEqual([]);
    expect(r.notMeasured).toContainEqual({ what: "Content gaps", reason: "Content gaps need a crawl" });
    expect(r.reachability).toBe("blocked");
  });

  it("unreachable site on a full day: no removed pages, page_state intact, reachability unreachable", async () => {
    await baseline();
    const before = await db.select().from(pageState);
    expect(before).toHaveLength(2);
    const runId = await newRun(db, siteId, dayFor(siteId, true));
    const deps = makeDeps(db, {
      crawl: vi.fn(async () =>
        crawlOf([page("/", { status: 500, internalLinks: [] })], { sitemap: { found: false, urls: [], errors: [] }, validators: new Map() }),
      ),
    });
    await executeDailyRun(runId, deps);

    expect((await getRun(db, runId)).status).toBe("succeeded");
    expect(await db.select().from(pageChanges)).toHaveLength(0);
    expect(await db.select().from(pageState)).toEqual(before);
    expect(deps.fetchCwv).not.toHaveBeenCalled();
    const r = await readout(db, runId);
    expect(r.reachability).toBe("unreachable");
    expect(r.notMeasured).toContainEqual({ what: "Site checks", reason: "Site could not be reached" });
    expect(r.changes).toEqual([]);
    expect(r.regressions).toEqual([]);
    expect(r.checks).toEqual({ newFindings: [], resolvedCodes: [], keys: null });
  });

  it("robots.txt blocking HUIbot is reported as blocked, not unreachable", async () => {
    await baseline();
    const before = await db.select().from(pageState);
    const runId = await newRun(db, siteId, dayFor(siteId, true));
    const deps = makeDeps(db, {
      crawl: vi.fn(async () =>
        crawlOf([], { robotsTxt: { found: true, raw: "User-agent: *\nDisallow: /", blocksAll: true, blockedAiCrawlers: [] }, sitemap: { found: false, urls: [], errors: [] } }),
      ),
    });
    await executeDailyRun(runId, deps);
    expect((await getRun(db, runId)).status).toBe("succeeded");
    expect(await db.select().from(pageState)).toEqual(before);
    expect(await db.select().from(pageChanges)).toHaveLength(0);
    const r = await readout(db, runId);
    expect(r.reachability).toBe("blocked");
    expect(r.notMeasured).toContainEqual({ what: "Site checks", reason: ROBOTS_BLOCKED_REASON });
    expect(r.checks.keys).toBeNull();
    expect(r.score.score).toBeNull();
  });

  it("without checks the daily score is null but carried categories stay for display", async () => {
    const auditAt = new Date("2026-12-12T12:00:00Z");
    const [auditRun] = await db.insert(runs).values({ siteId, type: "audit", mode: "paid", tokenBudget: 1000, status: "succeeded" }).returning();
    await db.insert(auditReports).values({
      runId: auditRun!.id,
      score: 70,
      partial: false,
      categoryScores: { technical: 1, content: 72, onPage: 1, schema: 1, performance: 88, aiReadiness: 64, images: 1 },
      actionPlan: [],
      notMeasured: [],
      createdAt: auditAt,
    });
    const runId = await newRun(db, siteId, "2026-12-14");
    await executeDailyRun(
      runId,
      makeDeps(db, { now: () => new Date("2026-12-14T06:00:00Z"), crawl: vi.fn(async () => crawlOf([page("/", { status: 502 })])) }),
    );
    const r = await readout(db, runId);
    expect(r.score.score).toBeNull();
    expect(r.score.partial).toBe(true);
    expect(r.score.categories.content).toBe(72);
    expect(r.score.carried).toContainEqual({ category: "content", from: auditAt.toISOString() });
  });

  it("a first run that stores nothing is not the baseline; the next reachable run is", async () => {
    const first = await newRun(db, siteId, dayFor(siteId, false));
    await executeDailyRun(first, makeDeps(db, { crawl: vi.fn(async () => crawlOf([page("/", { status: 403 })], { blocked: true })) }));
    const r = await readout(db, first);
    expect(r.baseline).toBe(false);
    expect(r.full).toBe(true);
    expect(await db.select().from(pageState)).toHaveLength(0);

    const next = await newRun(db, siteId, dayFor(siteId, false, (await getRun(db, first)).localDate!));
    await executeDailyRun(next, makeDeps(db));
    const r2 = await readout(db, next);
    expect(r2.baseline).toBe(true);
    expect(r2.reachability).toBe("ok");
    expect(r2.score.score).not.toBeNull();
  });

  it("score carries content and aiReadiness from latest audit with its date", async () => {
    const auditAt = new Date("2026-12-10T12:00:00Z");
    const [auditRun] = await db.insert(runs).values({ siteId, type: "audit", mode: "paid", tokenBudget: 1000, status: "succeeded" }).returning();
    await db.insert(auditReports).values({
      runId: auditRun!.id,
      score: 70,
      partial: false,
      categoryScores: { technical: 1, content: 72, onPage: 1, schema: 1, performance: 88, aiReadiness: 64, images: 1 },
      actionPlan: [],
      notMeasured: [],
      createdAt: auditAt,
    });
    const runId = await newRun(db, siteId, dayFor(siteId, false));
    const localDate = (await getRun(db, runId)).localDate!;
    // No PageSpeed key: performance comes from the few-days-old audit.
    await executeDailyRun(runId, makeDeps(db, { pagespeedKey: null, now: () => new Date(`${localDate}T06:00:00Z`) }));
    const r = await readout(db, runId);
    expect(r.score.categories.content).toBe(72);
    expect(r.score.categories.aiReadiness).toBe(64);
    expect(r.score.categories.performance).toBe(88);
    expect(r.score.carried).toEqual(
      expect.arrayContaining([
        { category: "content", from: auditAt.toISOString() },
        { category: "aiReadiness", from: auditAt.toISOString() },
        { category: "performance", from: auditAt.toISOString() },
      ]),
    );
    expect(r.score.partial).toBe(false);
  });

  it("performance older than 8 days becomes null and score is partial", async () => {
    // A full-day readout with PageSpeed 10 days before today.
    const old = await newRun(db, siteId, "2026-12-01");
    await executeDailyRun(old, makeDeps(db));
    expect((await readout(db, old)).score.categories.performance).toBe(95);

    const runId = await newRun(db, siteId, dayFor(siteId, false, "2026-12-10"));
    const localDate = (await getRun(db, runId)).localDate!;
    await executeDailyRun(runId, makeDeps(db, { now: () => new Date(`${localDate}T06:00:00Z`) }));
    const r = await readout(db, runId);
    expect(r.score.categories.performance).toBeNull();
    expect(r.score.partial).toBe(true);
    expect(r.notMeasured.some((n) => n.what === "performance")).toBe(true);
  });

  it("performance from a recent full-day readout is carried with its local date", async () => {
    const fullRun = await newRun(db, siteId, "2026-12-10");
    await executeDailyRun(fullRun, makeDeps(db));
    const runId = await newRun(db, siteId, dayFor(siteId, false, "2026-12-10"));
    const localDate = (await getRun(db, runId)).localDate!;
    await executeDailyRun(runId, makeDeps(db, { now: () => new Date(`${localDate}T06:00:00Z`) }));
    const r = await readout(db, runId);
    expect(r.score.categories.performance).toBe(95);
    expect(r.score.carried).toContainEqual({ category: "performance", from: "2026-12-10" });
  });

  it("a crash fails the run with fixed copy and a sanitized internal error", async () => {
    const runId = await newRun(db, siteId, dayFor(siteId, false));
    const deps = makeDeps(db, {
      crawl: vi.fn(async () => {
        throw new Error("boom psi-key");
      }),
    });
    await expect(executeDailyRun(runId, deps)).rejects.toBeInstanceOf(AuditRunError);
    const run = await getRun(db, runId);
    expect(run.status).toBe("failed");
    expect(run.error).toBe(DAILY_RUN_FAILED_MESSAGE);
    expect(run.internalError).toContain("boom");
    expect(run.internalError).not.toContain("psi-key");
    expect(await db.select().from(dailyReadouts)).toHaveLength(0);
    const [site] = await db.select().from(sites).where(eq(sites.id, siteId));
    expect(site!.lastDailySuccessAt).toBeNull();
  });

  it("a succeeded run is never re-run", async () => {
    const runId = await baseline();
    const deps = makeDeps(db);
    await executeDailyRun(runId, deps);
    expect(deps.crawl).not.toHaveBeenCalled();
    expect(await db.select().from(dailyReadouts)).toHaveLength(1);
  });
});
