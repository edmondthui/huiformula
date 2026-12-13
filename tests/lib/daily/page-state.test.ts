import { describe, expect, it } from "vitest";
import type { CrawlResult } from "@/lib/crawl/crawler";
import type { PageSnapshot } from "@/lib/crawl/types";
import { sites } from "@/lib/db/schema";
import { loadPageState, savePageState } from "@/lib/daily/page-state";
import { createTestDb } from "../../helpers/db";

function snap(url: string, over: Partial<PageSnapshot> = {}): PageSnapshot {
  return {
    url, status: 200, redirectChain: [], contentType: "text/html", title: url, metaDescription: null,
    canonical: null, robotsMeta: null, xRobotsTag: null, h1: [], h2: [], h3: [], wordCount: 10,
    textSample: "", internalLinks: [], externalLinks: [], images: [], jsonLd: [], hreflang: [],
    lang: "en", contentHash: `hash-${url}`, isHttps: true, mixedContent: [], truncated: false, ...over,
  };
}

function crawlOf(pages: PageSnapshot[], over: Partial<CrawlResult> = {}): CrawlResult {
  return {
    startUrl: "https://e.com/", origin: "https://e.com", pages,
    robotsTxt: { found: false, raw: null, blocksAll: false, blockedAiCrawlers: [] },
    sitemap: { found: false, urls: [], errors: [] }, llmsTxt: { found: false }, skipped: [],
    blocked: false, httpsRedirect: null, stats: { fetches: 0, notModified: 0, bytes: 0 },
    validators: new Map(), reused: new Set(), ...over,
  };
}

async function setup() {
  const db = await createTestDb();
  const [site] = await db
    .insert(sites)
    .values({ accountId: "acct_1", url: "https://e.com", domain: "e.com" })
    .returning();
  return { db, siteId: site.id };
}

const A = "https://e.com/a";
const B = "https://e.com/b";
const t1 = new Date("2026-12-12T06:00:00Z");
const t2 = new Date("2026-12-13T06:00:00Z");

describe("page state", () => {
  it("round-trips snapshot, etag and lastModified", async () => {
    const { db, siteId } = await setup();
    const crawl = crawlOf([snap(A)], {
      validators: new Map([[A, { etag: '"v1"', lastModified: "Mon, 01 Jan 2026 00:00:00 GMT" }]]),
    });
    await savePageState(db, siteId, crawl, [], t1);
    const loaded = await loadPageState(db, siteId);
    expect(loaded.get(A)).toEqual({
      etag: '"v1"',
      lastModified: "Mon, 01 Jan 2026 00:00:00 GMT",
      snapshot: snap(A),
    });
  });

  it("reused pages keep stored validators and snapshot, only lastSeenAt moves", async () => {
    const { db, siteId } = await setup();
    await savePageState(db, siteId, crawlOf([snap(A)], { validators: new Map([[A, { etag: '"v1"', lastModified: null }]]) }), [], t1);
    const again = crawlOf([snap(A, { title: "ignored" })], { reused: new Set([A]) });
    await savePageState(db, siteId, again, [], t2);
    const loaded = await loadPageState(db, siteId);
    expect(loaded.get(A)).toEqual({ etag: '"v1"', lastModified: null, snapshot: snap(A) });
    const rows = await db.query.pageState.findMany();
    expect(rows[0].lastSeenAt).toEqual(t2);
    expect(rows[0].firstSeenAt).toEqual(t1);
  });

  it("upsert replaces changed pages and stores non-2xx pages with lastStatus", async () => {
    const { db, siteId } = await setup();
    await savePageState(db, siteId, crawlOf([snap(A)]), [], t1);
    await savePageState(db, siteId, crawlOf([snap(A, { title: "New" }), snap(B, { status: 500 })]), [], t2);
    const loaded = await loadPageState(db, siteId);
    expect(loaded.get(A)?.snapshot.title).toBe("New");
    const rows = await db.query.pageState.findMany();
    expect(rows.find((r) => r.url === B)?.lastStatus).toBe(500);
    expect(rows).toHaveLength(2);
  });

  it("deletes the row for a removed_page change, including a 404 page in the crawl", async () => {
    const { db, siteId } = await setup();
    await savePageState(db, siteId, crawlOf([snap(A), snap(B)]), [], t1);
    const changes = [
      { url: A, kind: "removed_page" as const, before: 200, after: 404, regression: true },
      { url: B, kind: "removed_page" as const, before: 200, after: null, regression: true },
    ];
    await savePageState(db, siteId, crawlOf([snap(A, { status: 404 })]), changes, t2);
    expect((await loadPageState(db, siteId)).size).toBe(0);
  });
});
