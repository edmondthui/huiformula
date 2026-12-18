import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { SHOPIFY_MOVE_PLAN_MESSAGE, SHOPIFY_PLAN_NEEDED_MESSAGE } from "@/lib/connectors/platform-copy";
import type { Db } from "@/lib/db/client";
import { changeItems, findings, pageSnapshots, runs, sites } from "@/lib/db/schema";
import {
  buildProposeState,
  buildQueueView,
  INDEX_NOTE,
  latestSourceRun,
  lineDiff,
  manualCopyText,
  PAGE_SIZE,
  parseQueueFilters,
  pendingCounts,
  proposedRecently,
  SLUG_NOTE,
  STATUS_LABEL,
} from "@/lib/dashboard/queue";
import type { PageSnapshot } from "@/lib/crawl/types";
import { PAUSED_RUN_MESSAGE } from "@/lib/daily/run-display";
import { CHANGE_TYPE_LABEL, type ChangeTarget } from "@/lib/queue/types";
import { createTestDb } from "../../helpers/db";

let db: Db;
let siteId: string;
let otherId: string;
const NOW = new Date("2026-12-14T12:00:00Z");
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);

let seq = 0;
async function item(over: Partial<typeof changeItems.$inferInsert> = {}) {
  seq++;
  const target: ChangeTarget = { url: `https://example.com/p${seq}/`, objectType: "post", objectId: seq };
  const [row] = await db
    .insert(changeItems)
    .values({
      siteId,
      type: "seo_title",
      target,
      targetKey: `k${seq}`,
      currentValue: "Old",
      proposedValue: "New",
      reason: "Because",
      status: "pending",
      mode: "wordpress",
      createdAt: minutesAgo(1000 - seq),
      ...over,
    })
    .returning();
  return row;
}

beforeEach(async () => {
  db = await createTestDb();
  const [s, o] = await db
    .insert(sites)
    .values([
      { accountId: "acct", url: "https://example.com", domain: "example.com" },
      { accountId: "other", url: "https://other.example", domain: "other.example" },
    ])
    .returning();
  siteId = s.id;
  otherId = o.id;
});

describe("labels", () => {
  it("type and status labels match the product copy", () => {
    expect(Object.values(CHANGE_TYPE_LABEL)).toEqual([
      "SEO title", "Meta description", "Image alt text", "Broken link", "Canonical URL", "Section rewrite", "FAQ section",
      "Summary block", "Internal link", "Excerpt", "Categories and tags", "URL change", "Redirect", "Search visibility",
      "Structured data", "robots.txt", "llms.txt", "Site tagline", "Title template",
    ]);
    expect(STATUS_LABEL).toEqual({
      pending: "Waiting for you", approved: "Approved", rejected: "Rejected", applied: "Live", failed: "Failed",
      stale: "Changed on your site", rolled_back: "Undone",
    });
  });
});

describe("buildQueueView", () => {
  it("returns only this site's items, newest first, with counts per status and type", async () => {
    const a = await item();
    const b = await item({ type: "meta_description", status: "applied" });
    const c = await item({ type: "meta_description" });
    await item({ siteId: otherId });
    await item({ siteId: otherId, type: "robots_txt" });
    const view = await buildQueueView(db, siteId, {});
    expect(view.items.map((i) => i.id)).toEqual([c.id, b.id, a.id]);
    expect(view.total).toBe(3);
    expect(view.statusCounts.pending).toBe(2);
    expect(view.statusCounts.applied).toBe(1);
    expect(view.statusCounts.failed).toBe(0);
    expect(view.typeCounts).toEqual([
      { type: "seo_title", label: "SEO title", count: 1 },
      { type: "meta_description", label: "Meta description", count: 2 },
    ]);
    expect(view.pendingByType.map((p) => [p.type, p.count, p.bulk])).toEqual([["seo_title", 1, true], ["meta_description", 1, true]]);
  });

  it("an item that failed for want of a Shopify plan is marked so the plan link shows", async () => {
    const noPlan = await item({ mode: "shopify", status: "failed", error: SHOPIFY_PLAN_NEEDED_MESSAGE });
    // Stored before the plan moved to HUI's own picker.
    const old = await item({ mode: "shopify", status: "failed", error: "This store has no HUI plan yet. Choose a plan in Shopify, then Refresh this item." });
    const move = await item({ mode: "shopify", status: "failed", error: SHOPIFY_MOVE_PLAN_MESSAGE });
    const other = await item({ mode: "shopify", status: "failed", error: "Shopify refused the change." });
    const view = await buildQueueView(db, siteId);
    expect(view.items.find((i) => i.id === noPlan.id)?.planNeeded).toBe(true);
    expect(view.items.find((i) => i.id === old.id)?.planNeeded).toBe(true);
    expect(view.items.find((i) => i.id === move.id)?.planNeeded).toBe(true);
    expect(view.items.find((i) => i.id === other.id)?.planNeeded).toBe(false);
  });

  it("an id from another site never appears, even with filters", async () => {
    await item({ siteId: otherId, type: "llms_txt" });
    const view = await buildQueueView(db, siteId, { type: "llms_txt" });
    expect(view.items).toEqual([]);
    expect(view.typeCounts).toEqual([]);
  });

  it("filters by type and status", async () => {
    const t = await item({ type: "image_alt" });
    await item({ type: "image_alt", status: "rejected" });
    await item({ type: "seo_title" });
    expect((await buildQueueView(db, siteId, { type: "image_alt" })).items).toHaveLength(2);
    const both = await buildQueueView(db, siteId, { type: "image_alt", status: "pending" });
    expect(both.items.map((i) => i.id)).toEqual([t.id]);
    expect(both.filters).toEqual({ type: "image_alt", status: "pending" });
    // Counts stay site-wide.
    expect(both.statusCounts.pending).toBe(2);
  });

  it("pages 50 at a time", async () => {
    for (let i = 0; i < PAGE_SIZE + 3; i++) await item();
    const first = await buildQueueView(db, siteId, {});
    expect(first.items).toHaveLength(PAGE_SIZE);
    expect(first.pageCount).toBe(2);
    const second = await buildQueueView(db, siteId, { page: 2 });
    expect(second.items).toHaveLength(3);
    expect(second.page).toBe(2);
    expect(new Set([...first.items, ...second.items].map((i) => i.id)).size).toBe(PAGE_SIZE + 3);
  });

  it("items carry their seen stamp; Approve all names every pending item of the type, beyond this page (C1)", async () => {
    const rows: Awaited<ReturnType<typeof item>>[] = [];
    for (let i = 0; i < PAGE_SIZE + 2; i++) rows.push(await item());
    const applied = await item({ status: "applied" });
    await item({ siteId: otherId });
    const view = await buildQueueView(db, siteId, {});
    expect(view.items[0].seen).toBe((view.items[0].id === applied.id ? applied : rows.find((r) => r.id === view.items[0].id)!).updatedAt.getTime());
    const [titles] = view.pendingByType;
    expect(titles).toMatchObject({ type: "seo_title", count: PAGE_SIZE + 2, bulk: true });
    expect(titles.seen.map((s) => s.id).sort()).toEqual(rows.map((r) => r.id).sort());
    expect(titles.seen.every((s) => s.at === rows.find((r) => r.id === s.id)!.updatedAt.getTime())).toBe(true);
  });

  it("NEVER_AUTO types are not bulk-approvable", async () => {
    await item({ type: "robots_txt", target: { url: "https://example.com/", objectType: "site", objectId: null } });
    await item({ type: "noindex" });
    const view = await buildQueueView(db, siteId, {});
    expect(view.pendingByType.every((p) => p.bulk === false)).toBe(true);
    expect(view.pendingByType.every((p) => p.seen.length === 0)).toBe(true);
  });
});

describe("item view", () => {
  const view = async (over: Partial<typeof changeItems.$inferInsert>) => {
    const row = await item(over);
    return (await buildQueueView(db, siteId, {})).items.find((i) => i.id === row.id)!;
  };

  it("labels, page URL and reason", async () => {
    const v = await view({ status: "stale", auto: true });
    expect(v.typeLabel).toBe("SEO title");
    expect(v.statusLabel).toBe("Changed on your site");
    expect(v.pageUrl).toMatch(/^https:\/\/example\.com\/p\d+\/$/);
    expect(v.reason).toBe("Because");
    expect(v.auto).toBe(true);
    expect(v.current).toEqual({ kind: "text", text: "Old" });
    expect(v.proposed).toEqual({ kind: "text", text: "New" });
  });

  it("site-wide items have no page URL (Whole site)", async () => {
    const v = await view({ type: "site_tagline", target: { url: "https://example.com/", objectType: "site", objectId: null } });
    expect(v.pageUrl).toBeNull();
  });

  it("a redirect shows the old address", async () => {
    const v = await view({ type: "redirect", target: { url: "https://example.com/", objectType: "site", objectId: null, fromPath: "/old-page" }, currentValue: null, proposedValue: "https://example.com/new/" });
    expect(v.pageUrl).toBe("https://example.com/old-page");
    expect(v.current).toEqual({ kind: "none" });
  });

  it("HTML types are sanitized before they leave the server", async () => {
    const v = await view({
      type: "faq_section",
      currentValue: null,
      proposedValue: '<h2>FAQ</h2><script>alert(1)</script><p onclick="x()">Hi <a href="javascript:alert(1)">x</a></p><img src=x onerror=alert(1)>',
    });
    expect(v.current).toEqual({ kind: "none" });
    expect(v.proposed.kind).toBe("html");
    const html = (v.proposed as { html: string }).html;
    expect(html).toBe("<h2>FAQ</h2><p>Hi x</p>");
  });

  it("robots.txt, llms.txt and JSON-LD come with a line diff", async () => {
    const robots = await view({
      type: "robots_txt",
      target: { url: "https://example.com/", objectType: "site", objectId: null },
      mode: "manual",
      currentValue: "User-agent: *\nDisallow: /",
      proposedValue: "User-agent: *\nDisallow:",
    });
    expect(robots.diff).toEqual([
      { op: "same", text: "User-agent: *" },
      { op: "remove", text: "Disallow: /" },
      { op: "add", text: "Disallow:" },
    ]);
    expect(robots.manualStep).toBe("Replace your robots.txt with this.");
    const schema = await view({ type: "schema_jsonld", currentValue: null, proposedValue: '{"@context":"https://schema.org","@type":"Article"}' });
    expect(schema.diff?.every((d) => d.op === "add")).toBe(true);
    expect(schema.rawProposed).toContain('\n  "@type": "Article"');
  });

  it("a URL change shows old and new address with the redirect note", async () => {
    const v = await view({ type: "slug_change", target: { url: "https://example.com/blog/12345/", objectType: "post", objectId: 7 }, currentValue: "12345", proposedValue: "good-coffee" });
    expect(v.slugChange).toEqual({ from: "https://example.com/blog/12345/", to: "https://example.com/blog/good-coffee/" });
    expect(v.note).toBe(SLUG_NOTE);
  });

  it("noindex → index explains itself", async () => {
    const v = await view({ type: "noindex", currentValue: "noindex", proposedValue: "index" });
    expect(v.note).toBe(INDEX_NOTE);
    expect(v.editable).toBe(false);
  });

  it("edit limits come from the connector, hints are advice", async () => {
    const v = await view({});
    expect(v.editable).toBe(true);
    expect(v.editLimit).toBe(300);
    expect(v.editHint).toMatch(/60 characters/);
    const d = await view({ type: "meta_description" });
    expect(d.editHint).toMatch(/155 characters/);
  });

  it("manual items carry a step and a done note; undo only for applied WordPress items", async () => {
    const m = await view({ mode: "manual" });
    expect(m.manualStep).toMatch(/SEO title/);
    expect(m.doneNote).toBe("HUI checks your live page on the next daily check.");
    const ex = await view({ type: "excerpt", mode: "manual" });
    expect(ex.doneNote).toMatch(/can't check this/);
    expect(ex.current).toEqual({ kind: "text", text: "Old" });
    const self = await view({ type: "excerpt", mode: "manual", status: "applied", appliedAt: NOW, markedDoneAt: NOW });
    expect(self.selfReported).toBe(true);
    expect(self.statusLabel).toBe("Marked as done");
    const checked = await view({ mode: "manual", status: "applied", appliedAt: NOW, markedDoneAt: NOW });
    expect(checked.selfReported).toBe(false);
    expect(checked.statusLabel).toBe("Live");
    const live = await view({ status: "applied", appliedAt: NOW });
    expect(live.canUndo).toBe(true);
    expect((await view({ status: "applied", mode: "manual", appliedAt: NOW })).canUndo).toBe(false);
  });

  it("Copy text of a manual FAQ, summary or structured data carries HUI's markers (I4)", async () => {
    const faq = await view({ type: "faq_section", mode: "manual", proposedValue: "<h3>Q</h3><p>A</p>" });
    expect(faq.copyText).toBe("<!-- hui:faq -->\n<h3>Q</h3><p>A</p>\n<!-- /hui:faq -->");
    expect(faq.rawProposed).toBe("<h3>Q</h3><p>A</p>");
    expect(faq.manualStep).toMatch(/Keep the two hui:faq comment lines/);
    expect((await view({ type: "summary_block", mode: "manual", proposedValue: "<p>S</p>" })).copyText).toBe("<!-- hui:summary -->\n<p>S</p>\n<!-- /hui:summary -->");
    const ld = await view({ type: "schema_jsonld", mode: "manual", proposedValue: '{"@type":"Thing","name":"</script><b>"}' });
    expect(ld.copyText.startsWith('<script type="application/ld+json" data-hui="1">\n{')).toBe(true);
    expect(ld.copyText.endsWith("\n</script>")).toBe(true);
    expect(ld.copyText.match(/<\/script>/g)).toHaveLength(1);
    expect(manualCopyText("meta_description", "Plain")).toBe("Plain");
    // WordPress items are applied by HUI: nothing to wrap.
    expect((await view({ type: "faq_section", proposedValue: "<p>x</p>" })).copyText).toBe("<p>x</p>");
  });

  it("categories and tags read as text", async () => {
    const v = await view({ type: "post_terms", currentValue: '{"categories":["News"]}', proposedValue: '{"categories":["Coffee"],"tags":["beans","brew"]}' });
    expect(v.proposed).toEqual({ kind: "text", text: "Categories: Coffee. Tags: beans, brew" });
  });
});

describe("lineDiff", () => {
  it("handles empty sides", () => {
    expect(lineDiff("", "a\nb")).toEqual([{ op: "add", text: "a" }, { op: "add", text: "b" }]);
    expect(lineDiff("a", "")).toEqual([{ op: "remove", text: "a" }]);
  });
});

describe("parseQueueFilters", () => {
  it("drops unknown values", () => {
    expect(parseQueueFilters({ type: "seo_title", status: "applied", page: "2" })).toEqual({ type: "seo_title", status: "applied", page: 2 });
    expect(parseQueueFilters({ type: "drop table", status: ["pending"], page: "-1" })).toEqual({});
  });
});

describe("pendingCounts", () => {
  it("counts pending items per site", async () => {
    await item();
    await item();
    await item({ status: "applied" });
    await item({ siteId: otherId });
    const counts = await pendingCounts(db, [siteId, otherId]);
    expect(counts.get(siteId)).toBe(2);
    expect(counts.get(otherId)).toBe(1);
  });
});

describe("propose state", () => {
  async function run(type: "daily" | "audit" | "proposal", status: "succeeded" | "failed" | "running" | "queued", at: Date, site = siteId, mode: "paid" | "free" = "paid") {
    const [r] = await db
      .insert(runs)
      .values({ siteId: site, type, mode, tokenBudget: 0, status, startedAt: at, finishedAt: at, enqueuedAt: at, localDate: type === "daily" ? `2026-11-${String(++seq % 28 + 1).padStart(2, "0")}` : null })
      .returning();
    return r;
  }

  it("latest succeeded daily or audit run, never a failed one or another site's", async () => {
    await run("audit", "succeeded", minutesAgo(300));
    const daily = await run("daily", "succeeded", minutesAgo(200));
    await run("daily", "failed", minutesAgo(10));
    await run("audit", "succeeded", minutesAgo(5), otherId);
    expect((await latestSourceRun(db, siteId))?.id).toBe(daily.id);
  });

  it("a run skipped because the site was paused is never a source and never counts as recent", async () => {
    const daily = await run("daily", "succeeded", minutesAgo(300));
    for (const type of ["daily", "audit"] as const) {
      const skipped = await run(type, "succeeded", minutesAgo(10));
      await db.update(runs).set({ error: PAUSED_RUN_MESSAGE }).where(eq(runs.id, skipped.id));
    }
    expect((await latestSourceRun(db, siteId))?.id).toBe(daily.id);
    expect(await proposedRecently(db, siteId, NOW)).toBe(false);
  });

  it("a proposal run in the last hour counts as recent", async () => {
    await run("proposal", "succeeded", minutesAgo(61));
    expect(await proposedRecently(db, siteId, NOW)).toBe(false);
    await run("proposal", "running", minutesAgo(30), otherId);
    expect(await proposedRecently(db, siteId, NOW)).toBe(false);
    await run("proposal", "succeeded", minutesAgo(30));
    expect(await proposedRecently(db, siteId, NOW)).toBe(true);
  });

  it("a queued or running proposal run counts at any age", async () => {
    await run("proposal", "queued", minutesAgo(600));
    expect(await proposedRecently(db, siteId, NOW)).toBe(true);
  });

  it("a source run that just finished counts: its automatic proposal run is already enqueued", async () => {
    await run("audit", "succeeded", minutesAgo(30), siteId, "free");
    expect(await proposedRecently(db, siteId, NOW)).toBe(false); // free audits get no automatic proposals
    await run("audit", "failed", minutesAgo(20));
    expect(await proposedRecently(db, siteId, NOW)).toBe(false);
    await run("daily", "succeeded", minutesAgo(90));
    expect(await proposedRecently(db, siteId, NOW)).toBe(false);
    await run("daily", "succeeded", minutesAgo(30));
    expect(await proposedRecently(db, siteId, NOW)).toBe(true);
  });

  it("estimates tokens on the owner's key and prices known models only", async () => {
    const audit = await run("audit", "succeeded", minutesAgo(100));
    await db.insert(findings).values({ runId: audit.id, code: "MISSING_TITLE", url: "https://example.com/a/", severity: "high", category: "on_page", message: "m", evidence: {} });
    await db.insert(pageSnapshots).values({ runId: audit.id, url: "https://example.com/a/", data: snapshot("https://example.com/a/") });

    const noKey = await buildProposeState(db, siteId, null, "https://example.com", NOW);
    expect(noKey).toEqual({ hasSource: true, recent: false, hasKey: false, houseKey: false, tokens: null, costUsd: null });

    const priced = await buildProposeState(db, siteId, { model: "claude-sonnet-5-5", writerModel: null }, "https://example.com", NOW);
    expect(priced.hasKey).toBe(true);
    expect(priced.tokens).toBeGreaterThan(0);
    expect(priced.costUsd).toBeGreaterThan(0);

    // A title that already has an item (here: rejected) is not in the estimate (I1).
    const rejected = await item({ status: "rejected", target: { url: "https://example.com/a/", objectType: "post", objectId: 1 }, targetKey: "post:1" });
    const less = await buildProposeState(db, siteId, { model: "claude-sonnet-5-5", writerModel: null }, "https://example.com", NOW);
    expect(less.tokens).toBeLessThan(priced.tokens!);
    await db.delete(changeItems).where(eq(changeItems.id, rejected.id));

    const unknown = await buildProposeState(db, siteId, { model: "some-unknown-model", writerModel: null }, "https://example.com", NOW);
    expect(unknown.tokens).toBe(priced.tokens);
    expect(unknown.costUsd).toBeNull();
    const unknownWriter = await buildProposeState(db, siteId, { model: "claude-sonnet-5-5", writerModel: "mystery" }, "https://example.com", NOW);
    expect(unknownWriter.costUsd).toBeNull();
  });

  it("no source run: nothing to propose from", async () => {
    const s = await buildProposeState(db, siteId, null, "https://example.com", NOW);
    expect(s.hasSource).toBe(false);
  });
});

function snapshot(url: string): PageSnapshot {
  return {
    url, status: 200, contentType: "text/html", redirectChain: [], title: null, metaDescription: "d", h1: ["H"], h2: [], h3: [],
    canonical: null, robotsMeta: null, xRobotsTag: null, lang: "en", wordCount: 400, internalLinks: [], externalLinks: [], images: [],
    jsonLd: [], hreflang: [], textSample: "text", contentHash: "h", isHttps: true, mixedContent: [], truncated: false,
  };
}
