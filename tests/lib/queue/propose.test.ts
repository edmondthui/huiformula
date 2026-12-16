import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Connector, ReadResult } from "@/lib/connectors/types";
import type { PageSnapshot } from "@/lib/crawl/types";
import type { Db } from "@/lib/db/client";
import { changeItems, connections, dailyReadouts, findings, pageSnapshots, pageState, runs, siteSettings, sites } from "@/lib/db/schema";
import { manualConnector } from "@/lib/connectors/manual";
import { manualCopyText } from "@/lib/dashboard/queue";
import { MANUAL_STEP } from "@/lib/queue/copy";
import { rejectItem } from "@/lib/queue/items";
import { NOT_FOUND_YET, proposeChanges, type AiProposer, type ProposeDeps } from "@/lib/queue/propose";
import type { ChangeTarget, ChangeType } from "@/lib/queue/types";
import { capabilitiesFor, wordpressConnector } from "@/lib/connectors/wordpress";
import { shopifyCapabilities, shopifyConnector } from "@/lib/connectors/shopify";
import { shopifyClient } from "@/lib/connectors/shopify-client";
import { createTestDb } from "../../helpers/db";
import { fakeShopify } from "../../helpers/fake-shopify";
import { fakeWordPress } from "../../helpers/fake-wp";

const ORIGIN = "https://shop.example";
let db: Db;
let siteId: string;

function snap(url: string, over: Partial<PageSnapshot> = {}): PageSnapshot {
  return {
    url, status: 200, redirectChain: [], contentType: "text/html", title: "A page", metaDescription: null, canonical: null,
    robotsMeta: null, xRobotsTag: null, h1: [], h2: [], h3: [], wordCount: 300, textSample: "", internalLinks: [],
    externalLinks: [], images: [], jsonLd: [], hreflang: [], lang: "en", contentHash: "h", isHttps: true, mixedContent: [],
    truncated: false, ...over,
  };
}

type FindingRow = { code: string; url: string | null; evidence?: Record<string, unknown> };

async function auditRun(rows: FindingRow[], snaps: PageSnapshot[] = []): Promise<string> {
  const [run] = await db.insert(runs).values({ siteId, type: "audit", mode: "beta", status: "succeeded", tokenBudget: 1 }).returning();
  if (rows.length) {
    await db.insert(findings).values(
      rows.map((r) => ({ runId: run.id, code: r.code, category: "technical", severity: "low", url: r.url, message: "m", evidence: r.evidence ?? {} })),
    );
  }
  if (snaps.length) await db.insert(pageSnapshots).values(snaps.map((s) => ({ runId: run.id, url: s.url, data: s })));
  return run.id;
}

async function proposalRun(): Promise<string> {
  const [run] = await db.insert(runs).values({ siteId, type: "proposal", mode: "paid", status: "running", tokenBudget: 120_000 }).returning();
  return run.id;
}

interface FakeOpts {
  platform?: "wordpress" | "shopify" | "manual";
  supports?: (type: ChangeType, target?: ChangeTarget) => boolean;
  read?: (type: ChangeType, target: ChangeTarget) => ReadResult;
}
function fake(opts: FakeOpts = {}): Connector & { reads: [ChangeType, ChangeTarget][] } {
  const reads: [ChangeType, ChangeTarget][] = [];
  return {
    reads,
    platform: opts.platform ?? "wordpress",
    supports: opts.supports ?? ((_t, target) => target === undefined || target.objectType !== null),
    resolve: async (url) => ({ url, objectType: "post", objectId: Number(/\d+/.exec(url)?.[0] ?? 1) }),
    read: async (type, target) => {
      reads.push([type, target]);
      return opts.read ? opts.read(type, target) : { ok: true, value: null };
    },
  };
}

const items = () => db.select().from(changeItems);
let enqueue: ReturnType<typeof vi.fn<(id: string) => Promise<void>>>;
const deps = (over: Partial<ProposeDeps> = {}): ProposeDeps => ({ connector: fake(), enqueue, refresh: async () => null, ...over });
async function propose(sourceRunId: string, over: Partial<ProposeDeps> = {}) {
  return proposeChanges(db, { siteId, sourceRunId, proposalRunId: await proposalRun() }, deps(over));
}

beforeEach(async () => {
  db = await createTestDb();
  const [s] = await db.insert(sites).values({ accountId: "acct", url: `${ORIGIN}/`, domain: "shop.example" }).returning();
  siteId = s.id;
  enqueue = vi.fn(async () => {});
});

describe("proposeChanges: deterministic items", () => {
  it("stores a pending item with the value read through the connector, never the crawl", async () => {
    const run = await auditRun([{ code: "NOINDEX_HOME", url: `${ORIGIN}/` }], [snap(`${ORIGIN}/`, { robotsMeta: "noindex, nofollow" })]);
    const connector = fake({ read: () => ({ ok: true, value: "noindex" }) });
    const res = await propose(run, { connector });
    const [item] = await items();
    expect(item).toMatchObject({
      type: "noindex",
      status: "pending",
      mode: "wordpress",
      currentValue: "noindex",
      proposedValue: "index",
      reason: "Your home page is hidden from Google.",
      findingCode: "NOINDEX_HOME",
      sourceRunId: run,
      target: { url: `${ORIGIN}/`, objectType: "post", objectId: 1 },
    });
    expect(connector.reads).toEqual([["noindex", item.target]]);
    expect(res.created).toEqual([item.id]);
  });

  it("broken links: target carries the link and its anchor text; current is the linked form", async () => {
    const page = snap(`${ORIGIN}/p7/`, { internalLinks: [`${ORIGIN}/gone/`] });
    const run = await auditRun([{ code: "BROKEN_INTERNAL_LINK", url: page.url, evidence: { links: [{ href: `${ORIGIN}/gone`, status: 404 }] } }], [page]);
    const linked = `<a href="${ORIGIN}/gone/">Spring sale</a>`;
    const connector = fake({ read: () => ({ ok: true, value: linked }) });
    await propose(run, { connector });
    const [item] = await items();
    expect(item).toMatchObject({
      type: "broken_link_fix",
      currentValue: linked,
      proposedValue: "Spring sale",
      reason: `Links to ${ORIGIN}/gone, which returns 404.`,
      target: { url: page.url, objectType: "post", objectId: 7, linkHref: `${ORIGIN}/gone/`, anchorText: "Spring sale" },
    });
    expect(item.targetKey).toBe(`post:7|link:${ORIGIN}/gone/|anchor:Spring sale>`);
  });

  it("skips a draft whose live value can't be read", async () => {
    const run = await auditRun([{ code: "MISSING_CANONICAL", url: `${ORIGIN}/p2/` }]);
    const res = await propose(run, { connector: fake({ read: () => ({ ok: false, reason: "Could not load the page.", transient: true }) }) });
    expect(await items()).toEqual([]);
    expect(res.created).toEqual([]);
  });

  it("falls back to manual mode (read from the live page) when the connector can't change the target", async () => {
    const run = await auditRun([{ code: "MISSING_CANONICAL", url: `${ORIGIN}/p2/` }]);
    const connector = fake({ supports: (type) => type !== "canonical" });
    const pageReader = fake({ platform: "manual", read: () => ({ ok: true, value: null }) });
    await propose(run, { connector, pageReader });
    const [item] = await items();
    expect(item).toMatchObject({ type: "canonical", mode: "manual", proposedValue: `${ORIGIN}/p2/` });
    expect(connector.reads).toEqual([]);
    expect(pageReader.reads).toHaveLength(1);
  });

  it("the manual connector gives manual items", async () => {
    const run = await auditRun([{ code: "MISSING_CANONICAL", url: `${ORIGIN}/p2/` }]);
    await propose(run, { connector: fake({ platform: "manual", supports: () => true }) });
    expect((await items())[0].mode).toBe("manual");
  });

  it("mode is shopify when the shopify connector supports the type, manual when it does not", async () => {
    const run = await auditRun(
      [
        { code: "MISSING_CANONICAL", url: `${ORIGIN}/p2/` },
        { code: "NOINDEX_HOME", url: `${ORIGIN}/` },
      ],
      [snap(`${ORIGIN}/`, { robotsMeta: "noindex" })],
    );
    const connector = fake({ platform: "shopify", supports: (type) => type !== "canonical", read: () => ({ ok: true, value: "noindex" }) });
    const pageReader = fake({ platform: "manual", read: () => ({ ok: true, value: null }) });
    await propose(run, { connector, pageReader });
    const modes = Object.fromEntries((await items()).map((i) => [i.type, i.mode]));
    expect(modes).toEqual({ canonical: "manual", noindex: "shopify" });
  });

  describe("Shopify: a value the store can't give HUI becomes a manual item", () => {
    const SHOP = "hui-dev-test.myshopify.com";
    const CDN = "https://cdn.shopify.com/s/files/1/0001/0002";
    const BEAR: ChangeTarget = { url: `${ORIGIN}/products/bear`, objectType: "product", objectId: 812, imageSrc: `${ORIGIN}/cdn/shop/files/bear_800x.jpg?v=9` };
    const altDraft = (target: ChangeTarget = BEAR): AiProposer => ({
      propose: async () => ({ outcome: "ran", drafts: [{ type: "image_alt", target, proposedValue: "A plush bear", reason: "The image has no alt text." }] }),
    });
    function store(media: { id: string; alt: string | null; url: string | null }[]) {
      const shop = fakeShopify();
      shop.addObject({ type: "product", id: 812, handle: "bear", media });
      const scopes = ["write_products", "write_content", "write_files"];
      const connector = shopifyConnector(
        { shopDomain: SHOP, primaryHost: "shop.example", shopName: "Shop", scopes, capabilities: shopifyCapabilities(scopes) },
        shopifyClient({ shopDomain: SHOP, getToken: async () => shop.store.accessToken, fetch: shop.fetch, sleep: async () => undefined }),
      );
      return { shop, connector };
    }
    const front = { id: "gid://shopify/MediaImage/1", alt: "", url: `${CDN}/files/bear.jpg?v=9` };

    it("an image with two matching media files becomes a manual item", async () => {
      const { shop, connector } = store([front, { id: "gid://shopify/MediaImage/2", alt: "Other", url: `${CDN}/files/bear_1024x1024.jpg?v=2` }]);
      const pageReader = fake({ platform: "manual", read: () => ({ ok: true, value: null }) });
      const res = await propose(await auditRun([]), { connector, pageReader, ai: altDraft() });
      const [item] = await items();
      expect(item).toMatchObject({ type: "image_alt", mode: "manual", status: "pending", currentValue: null, proposedValue: "A plush bear", target: BEAR });
      expect(res.created).toEqual([item.id]);
      // The value came from the live page, and nothing was written to the store.
      expect(pageReader.reads).toEqual([["image_alt", BEAR]]);
      expect(shop.graphqlCalls().every((call) => /^\s*query\b/.test(call.document ?? ""))).toBe(true);
    });

    it("a manual item made this way is never auto-approved", async () => {
      await db.insert(siteSettings).values({ siteId, autoTypes: ["image_alt"] });
      const { connector } = store([front, { ...front, id: "gid://shopify/MediaImage/2" }]);
      const res = await propose(await auditRun([]), { connector, pageReader: fake({ platform: "manual" }), ai: altDraft() });
      expect((await items())[0]).toMatchObject({ mode: "manual", status: "pending", auto: false });
      expect(res.autoApproved).toEqual([]);
      expect(enqueue).not.toHaveBeenCalled();
    });

    it("an image with exactly one matching media file is a Shopify item read from the store", async () => {
      const { connector } = store([front]);
      const pageReader = fake({ platform: "manual", read: () => ({ ok: true, value: "from the page" }) });
      await propose(await auditRun([]), { connector, pageReader, ai: altDraft() });
      expect((await items())[0]).toMatchObject({ type: "image_alt", mode: "shopify", currentValue: null });
      expect(pageReader.reads).toEqual([]);
    });

    it("a store outage makes no item: the next run reads it again", async () => {
      const { shop, connector } = store([front]);
      shop.store.graphqlStatuses.push(503);
      const pageReader = fake({ platform: "manual", read: () => ({ ok: true, value: null }) });
      await propose(await auditRun([]), { connector, pageReader, ai: altDraft() });
      expect(await items()).toEqual([]);
      expect(pageReader.reads).toEqual([]);
    });

    it("no item when the live page can't give the value either, or there is no page reader", async () => {
      const two = [front, { ...front, id: "gid://shopify/MediaImage/2" }];
      await propose(await auditRun([]), { connector: store(two).connector, pageReader: fake({ platform: "manual", read: () => ({ ok: false, reason: "Image not found.", transient: false }) }), ai: altDraft() });
      await propose(await auditRun([]), { connector: store(two).connector, ai: altDraft() });
      expect(await items()).toEqual([]);
    });

    it("a reply HUI didn't expect, or a product that is gone, makes no item: only not-found does", async () => {
      const unexpected = store([front]);
      unexpected.shop.setIntercept((call) => (call.operation === "HuiProductMedia" ? unexpected.shop.json(200, { data: { product: { id: "gid://shopify/Product/812", media: null } } }) : undefined));
      const pageReader = fake({ platform: "manual", read: () => ({ ok: true, value: null }) });
      await propose(await auditRun([]), { connector: unexpected.connector, pageReader, ai: altDraft() });
      expect(await unexpected.connector.read("image_alt", BEAR)).toEqual({ ok: false, reason: "Shopify sent a reply HUI didn't expect.", transient: false });

      const gone = store([front]);
      gone.shop.store.objects.clear();
      await propose(await auditRun([]), { connector: gone.connector, pageReader, ai: altDraft() });
      expect(await gone.connector.read("image_alt", BEAR)).toEqual({ ok: false, reason: "This page no longer exists in Shopify.", transient: false });

      expect(await items()).toEqual([]);
      expect(pageReader.reads).toEqual([]);
    });

    it("a section, link or phrase the store's body doesn't hold becomes a manual item too", async () => {
      const { connector } = store([front]);
      const pageReader = fake({ platform: "manual", read: () => ({ ok: true, value: `<a href="${ORIGIN}/gone">Spring sale</a>` }) });
      const target: ChangeTarget = { url: `${ORIGIN}/products/bear`, objectType: "product", objectId: 812, linkHref: `${ORIGIN}/gone`, anchorText: "Spring sale" };
      const ai: AiProposer = { propose: async () => ({ outcome: "ran", drafts: [{ type: "broken_link_fix", target, proposedValue: "Spring sale", reason: "Broken link." }] }) };
      await propose(await auditRun([]), { connector, pageReader, ai });
      expect((await items())[0]).toMatchObject({ type: "broken_link_fix", mode: "manual" });
    });

    it("a rejected token still stops the run and marks the connection", async () => {
      await db.insert(connections).values({ siteId, platform: "shopify", status: "active", shopDomain: SHOP, secretEnc: "", capabilities: [] });
      const { shop, connector } = store([front]);
      shop.store.graphqlStatuses.push(401, 401);
      const pageReader = fake({ platform: "manual", read: () => ({ ok: true, value: null }) });
      await propose(await auditRun([]), { connector, pageReader, ai: altDraft() });
      expect(await items()).toEqual([]);
      expect(pageReader.reads).toEqual([]);
      expect((await db.select().from(connections))[0].status).toBe("error");
    });

    it("WordPress is unchanged: a value its connector can't read makes no item", async () => {
      const connector = fake({ read: () => ({ ok: false, reason: "Image not found exactly once in the post content.", transient: false }) });
      const pageReader = fake({ platform: "manual", read: () => ({ ok: true, value: null }) });
      await propose(await auditRun([]), { connector, pageReader, ai: altDraft({ url: `${ORIGIN}/p7/`, objectType: "post", objectId: 7, imageSrc: `${ORIGIN}/a.png` }) });
      expect(await items()).toEqual([]);
      expect(pageReader.reads).toEqual([]);
    });
  });

  it("robots.txt proposals keep the Sitemap lines WordPress reports", async () => {
    const served = "User-agent: *\nDisallow: /wp-admin/\n\nUser-agent: GPTBot\nDisallow: /\n";
    const run = await auditRun([{ code: "AI_CRAWLERS_BLOCKED", url: null }]);
    const connector = fake({ read: () => ({ ok: true, value: null }) });
    connector.supports = (_type, target) => target === undefined || target.objectType === "site";
    connector.robotsTxt = async () => ({ stored: null, served, physical: false, discouraged: false, sitemaps: [`Sitemap: ${ORIGIN}/wp-sitemap.xml`] });
    await propose(run, { connector });
    const [item] = await items();
    expect(item).toMatchObject({ type: "robots_txt", mode: "wordpress", currentValue: null, target: { url: `${ORIGIN}/`, objectType: "site" } });
    expect(item.proposedValue).toBe(`User-agent: *\nDisallow: /wp-admin/\n\nSitemap: ${ORIGIN}/wp-sitemap.xml`);
    expect(item.targetKey).toBe("site:robots_txt");
  });

  it("manual robots.txt proposals take the sitemap from the crawl", async () => {
    const run = await auditRun([{ code: "NO_ROBOTS", url: null }]);
    await propose(run, { connector: fake({ platform: "manual", supports: () => true, read: () => ({ ok: true, value: null }) }) });
    expect((await items())[0].proposedValue).toBe(`User-agent: *\nAllow: /\n\nSitemap: ${ORIGIN}/sitemap.xml`);
  });

  it("no sitemap line when the crawl found no sitemap", async () => {
    const run = await auditRun([{ code: "NO_ROBOTS", url: null }, { code: "NO_SITEMAP", url: null }]);
    await propose(run, { connector: fake({ platform: "manual", supports: () => true, read: () => ({ ok: true, value: null }) }) });
    expect((await items())[0].proposedValue).toBe("User-agent: *\nAllow: /");
  });

  it("works from a daily run: the readout's finding keys and the site's page state", async () => {
    const [run] = await db.insert(runs).values({ siteId, type: "daily", mode: "beta", status: "succeeded", tokenBudget: 0, localDate: "2026-12-13" }).returning();
    await db.insert(dailyReadouts).values({ runId: run.id, siteId, data: { checks: { keys: [`MISSING_CANONICAL|${ORIGIN}/p3/`, "NO_LLMS_TXT|"] } } });
    await db.insert(pageState).values({ siteId, url: `${ORIGIN}/`, snapshot: snap(`${ORIGIN}/`, { title: "Shop" }) });
    await propose(run.id, { connector: fake({ platform: "manual", supports: () => true }) });
    const rows = await items();
    expect(rows.map((r) => r.type).sort()).toEqual(["canonical", "llms_txt"]);
    expect(rows.find((r) => r.type === "llms_txt")!.proposedValue).toContain(`- [Shop](${ORIGIN}/)`);
  });

  it("does nothing for a run of another site or one that didn't succeed", async () => {
    const [other] = await db.insert(sites).values({ accountId: "x", url: "https://other.example/", domain: "other.example" }).returning();
    const [run] = await db.insert(runs).values({ siteId: other.id, type: "audit", mode: "beta", status: "succeeded", tokenBudget: 1 }).returning();
    await db.insert(findings).values({ runId: run.id, code: "MISSING_CANONICAL", category: "technical", severity: "low", url: `${ORIGIN}/p1/`, message: "m", evidence: {} });
    await propose(run.id);
    const [failed] = await db.insert(runs).values({ siteId, type: "audit", mode: "beta", status: "failed", tokenBudget: 1 }).returning();
    await propose(failed.id);
    expect(await items()).toEqual([]);
  });

  it("refreshes the WordPress connection before building the connector", async () => {
    const order: string[] = [];
    const run = await auditRun([]);
    await propose(run, {
      refresh: async () => void order.push("refresh"),
      connector: async () => {
        order.push("connector");
        return fake();
      },
    });
    expect(order).toEqual(["refresh", "connector"]);
  });
});

describe("Review Focus 2: one pending item per target, rejected proposals stay rejected", () => {
  const home = (desc: string) => snap(`${ORIGIN}/`, { title: "Shop", metaDescription: desc });

  it("the next run supersedes the pending item instead of adding a second", async () => {
    const connector = () => fake({ platform: "manual", supports: () => true });
    await propose(await auditRun([{ code: "NO_LLMS_TXT", url: null }], [home("First.")]), { connector: connector() });
    const first = await items();
    await propose(await auditRun([{ code: "NO_LLMS_TXT", url: null }], [home("Second.")]), { connector: connector() });
    const after = await items();
    expect(after).toHaveLength(1);
    expect(after[0].id).toBe(first[0].id);
    expect(after[0].proposedValue).toContain("> Second.");
  });

  it("a rejected proposal is not re-created by the next run", async () => {
    await propose(await auditRun([{ code: "MISSING_CANONICAL", url: `${ORIGIN}/p1/` }]));
    const [item] = await items();
    expect(await rejectItem(db, item.id)).toBe(true);
    const res = await propose(await auditRun([{ code: "MISSING_CANONICAL", url: `${ORIGIN}/p1/` }]));
    expect(res.created).toEqual([]);
    const rows = await items();
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("rejected");
  });
});

describe("an undo sticks (I2)", () => {
  it("a change the owner undid is not proposed again, and auto mode can't put it back", async () => {
    await propose(await auditRun([{ code: "MISSING_CANONICAL", url: `${ORIGIN}/p1/` }]));
    const [item] = await items();
    await db.update(changeItems).set({ status: "rolled_back", appliedAt: new Date(), appliedValue: item.proposedValue }).where(eq(changeItems.id, item.id));
    await db.insert(siteSettings).values({ siteId, autoTypes: ["canonical"] }).onConflictDoUpdate({ target: siteSettings.siteId, set: { autoTypes: ["canonical"] } });
    const res = await propose(await auditRun([{ code: "MISSING_CANONICAL", url: `${ORIGIN}/p1/` }]));
    expect(res.created).toEqual([]);
    expect(res.autoApproved).toEqual([]);
    expect(enqueue).not.toHaveBeenCalled();
    const rows = await items();
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("rolled_back");
  });
});

describe("auto mode", () => {
  const canonicalRun = () => auditRun([{ code: "MISSING_CANONICAL", url: `${ORIGIN}/p1/` }]);

  it("auto off: the item waits for the owner", async () => {
    await propose(await canonicalRun());
    expect((await items())[0]).toMatchObject({ status: "pending", auto: false });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("auto on for the type: approved automatically and handed to the apply task", async () => {
    await db.insert(siteSettings).values({ siteId, autoTypes: ["canonical"] });
    const res = await propose(await canonicalRun());
    const [item] = await items();
    expect(item).toMatchObject({ status: "approved", auto: true, approvedBy: "acct" });
    expect(item.approvedAt).toBeInstanceOf(Date);
    expect(enqueue).toHaveBeenCalledWith(item.id);
    expect(res.autoApproved).toEqual([item.id]);
  });

  it("never automatic: noindex stays pending even when switched on in settings", async () => {
    await db.insert(siteSettings).values({ siteId, autoTypes: ["noindex", "canonical"] });
    await propose(await auditRun([{ code: "NOINDEX_HOME", url: `${ORIGIN}/` }]), { connector: fake({ read: () => ({ ok: true, value: "noindex" }) }) });
    expect((await items())[0]).toMatchObject({ type: "noindex", status: "pending", auto: false });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("manual items are never approved automatically", async () => {
    await db.insert(siteSettings).values({ siteId, autoTypes: ["canonical"] });
    await propose(await canonicalRun(), { connector: fake({ platform: "manual", supports: () => true }) });
    expect((await items())[0]).toMatchObject({ status: "pending", auto: false });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("a failed hand-off puts the item back to pending and doesn't fail the run", async () => {
    await db.insert(siteSettings).values({ siteId, autoTypes: ["canonical"] });
    enqueue.mockRejectedValueOnce(new Error("trigger down"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await propose(await canonicalRun());
    expect((await items())[0]).toMatchObject({ status: "pending", auto: false, approvedBy: null, approvedAt: null });
    expect(warn.mock.calls.flat().join(" ")).not.toContain("trigger down");
    warn.mockRestore();
  });
});

describe("manual verification", () => {
  async function markedDone(type: ChangeType = "canonical"): Promise<string> {
    const [row] = await db
      .insert(changeItems)
      .values({
        siteId,
        type,
        target: { url: `${ORIGIN}/p1/`, objectType: null, objectId: null },
        targetKey: `url:${ORIGIN}/p1/`,
        currentValue: null,
        proposedValue: `${ORIGIN}/p1/`,
        reason: "r",
        status: "approved",
        mode: "manual",
        approvedBy: "acct",
        approvedAt: new Date(),
        markedDoneAt: new Date(),
      })
      .returning();
    return row.id;
  }
  const byId = async (id: string) => (await db.select().from(changeItems).where(eq(changeItems.id, id)))[0];

  it("live value equals the proposal → applied", async () => {
    const id = await markedDone();
    const reader = fake({ platform: "manual", read: () => ({ ok: true, value: `${ORIGIN}/p1/` }) });
    const res = await propose(await auditRun([]), { connector: reader });
    expect(await byId(id)).toMatchObject({ status: "applied", appliedValue: `${ORIGIN}/p1/`, preChangeValue: null, error: null });
    expect((await byId(id)).appliedAt).toBeInstanceOf(Date);
    expect(res.verified).toEqual({ applied: 1, reopened: 0 });
  });

  it("not on the live page → back to pending with a note", async () => {
    const id = await markedDone();
    const reader = fake({ platform: "manual", read: () => ({ ok: true, value: `${ORIGIN}/elsewhere/` }) });
    const res = await propose(await auditRun([]), { connector: reader });
    expect(await byId(id)).toMatchObject({ status: "pending", error: NOT_FOUND_YET, markedDoneAt: null, approvedAt: null, approvedBy: null });
    expect(NOT_FOUND_YET).toBe("Not found on the live page yet.");
    expect(res.verified).toEqual({ applied: 0, reopened: 1 });
  });

  it("a page that couldn't be loaded is checked again next time", async () => {
    const id = await markedDone();
    await propose(await auditRun([]), { connector: fake({ platform: "manual", read: () => ({ ok: false, reason: "Could not load the page.", transient: true }) }) });
    expect((await byId(id)).status).toBe("approved");
  });

  describe("FAQ, summary and structured data pasted by hand (I4)", () => {
    const FAQ = "<h3>How fresh are the beans?</h3><p>Roasted to order.</p>";
    const JSONLD = '{"@context":"https://schema.org","@type":"Organization","name":"Shop <b>"}';
    const cases: [ChangeType, string][] = [
      ["faq_section", FAQ],
      ["summary_block", "<p>We roast coffee to order.</p>"],
      ["schema_jsonld", JSONLD],
    ];
    async function waiting(type: ChangeType, proposedValue: string): Promise<string> {
      const id = await markedDone(type);
      await db.update(changeItems).set({ proposedValue }).where(eq(changeItems.id, id));
      return id;
    }
    const pageWith = (body: string) => manualConnector(async () => `<html><head><title>T</title></head><body><h1>Shop</h1>${body}<p>Footer</p></body></html>`);

    it.each(cases)("%s: the text Copy gives, pasted as it is, is found → applied", async (type, value) => {
      const id = await waiting(type, value);
      const res = await propose(await auditRun([]), { connector: pageWith(manualCopyText(type, value)) });
      expect(res.verified).toEqual({ applied: 1, reopened: 0 });
      expect(await byId(id)).toMatchObject({ status: "applied", error: null });
    });

    it.each(cases)("%s: pasted without HUI's markers is not found → back to pending with the note", async (type, value) => {
      const id = await waiting(type, value);
      const bare = type === "schema_jsonld" ? `<script type="application/ld+json">${value}</script>` : value;
      const res = await propose(await auditRun([]), { connector: pageWith(bare) });
      expect(res.verified).toEqual({ applied: 0, reopened: 1 });
      expect(await byId(id)).toMatchObject({ status: "pending", error: NOT_FOUND_YET });
    });

    it("the manual step tells the owner to keep the markers", () => {
      expect(MANUAL_STEP.faq_section).toMatch(/Keep the two hui:faq comment lines/);
      expect(MANUAL_STEP.summary_block).toMatch(/Keep the two hui:summary comment lines/);
      expect(MANUAL_STEP.schema_jsonld).toMatch(/Keep data-hui="1"/);
      expect(manualCopyText("seo_title", "A title")).toBe("A title");
    });
  });

  it("verifies through the live-page reader on a WordPress site", async () => {
    const id = await markedDone();
    const connector = fake({ read: () => ({ ok: true, value: null }) });
    const pageReader = fake({ platform: "manual", read: () => ({ ok: true, value: `${ORIGIN}/p1/` }) });
    await propose(await auditRun([]), { connector, pageReader });
    expect((await byId(id)).status).toBe("applied");
    expect(connector.reads).toEqual([]);
  });
});

describe("AI hook", () => {
  it("passes the source data and connector, re-reads the live value and stores the drafts", async () => {
    const page = snap(`${ORIGIN}/p4/`);
    const run = await auditRun([{ code: "TITLE_LENGTH", url: page.url, evidence: { title: "Hi" } }], [page]);
    const connector = fake({ read: () => ({ ok: true, value: "Live title" }) });
    const ai: AiProposer = {
      propose: vi.fn(async (ctx) => {
        expect(ctx).toMatchObject({ siteId, accountId: "acct", siteUrl: `${ORIGIN}/`, sourceRunId: run });
        expect(ctx.findings).toEqual([{ code: "TITLE_LENGTH", url: page.url, evidence: { title: "Hi" } }]);
        expect(ctx.snapshots).toEqual([page]);
        expect(ctx.connector).toBe(connector);
        const target = await ctx.connector.resolve(page.url);
        return {
          outcome: "ran" as const,
          drafts: [
            { type: "seo_title" as const, target, proposedValue: "A clear, useful title for page four", reason: "Too short.", findingCode: "TITLE_LENGTH" },
            { type: "seo_title" as const, target: { ...target, objectId: 99 }, proposedValue: "<script>x</script>", reason: "bad" },
          ],
        };
      }),
    };
    const res = await propose(run, { connector, ai });
    const rows = await items();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: "seo_title", currentValue: "Live title", proposedValue: "A clear, useful title for page four", mode: "wordpress" });
    expect(res.ai).toBe("ran");
  });

  it("never stores a section rewrite for an empty section, nor an internal link that isn't the fixed linked form to this site", async () => {
    const run = await auditRun([]);
    const target = { url: `${ORIGIN}/p4/`, objectType: "post" as const, objectId: 4 };
    const connector = fake({ read: (type) => ({ ok: true, value: type === "internal_link" ? "espresso guide" : null }) });
    const ai: AiProposer = {
      propose: async () => ({
        outcome: "ran" as const,
        drafts: [
          { type: "content_edit" as const, target: { ...target, sectionHeading: "About" }, proposedValue: "<p>New text.</p>", reason: "r" },
          { type: "internal_link" as const, target: { ...target, anchorText: "espresso guide", linkTo: "https://evil.example/x" }, proposedValue: '<a href="https://evil.example/x">espresso guide</a>', reason: "r" },
          { type: "internal_link" as const, target: { ...target, anchorText: "espresso guide", linkTo: `${ORIGIN}/guide/` }, proposedValue: `<a href="${ORIGIN}/guide/" onclick="x">espresso guide</a>`, reason: "r" },
          { type: "internal_link" as const, target: { ...target, anchorText: "espresso guide", linkTo: `${ORIGIN}/ok/` }, proposedValue: `<a href="${ORIGIN}/ok/">espresso guide</a>`, reason: "r" },
        ],
      }),
    };
    await propose(run, { connector, ai });
    const rows = await items();
    expect(rows.map((r) => [r.type, r.proposedValue])).toEqual([["internal_link", `<a href="${ORIGIN}/ok/">espresso guide</a>`]]);
  });

  it("a rejected WordPress login inside the AI step marks the connection", async () => {
    const { ConnectorError } = await import("@/lib/connectors/types");
    await db.insert(connections).values({ siteId, platform: "wordpress", status: "active", wpUrl: ORIGIN, wpUser: "u", secretEnc: "x", capabilities: [] });
    const res = await propose(await auditRun([]), { ai: { propose: async () => { throw new ConnectorError("nope", { authFailed: true }); } } });
    expect(res.ai).toBe("error");
    expect((await db.select().from(connections))[0].status).toBe("error");
  });

  it("a rejected Shopify login inside the AI step marks the connection with the Shopify reconnect copy", async () => {
    const { ConnectorError } = await import("@/lib/connectors/types");
    await db.insert(connections).values({ siteId, platform: "shopify", status: "active", shopDomain: "hui-dev-test.myshopify.com", secretEnc: "", capabilities: [] });
    const res = await propose(await auditRun([]), { connector: fake({ platform: "shopify" }), ai: { propose: async () => { throw new ConnectorError("nope", { authFailed: true }); } } });
    expect(res.ai).toBe("error");
    expect((await db.select().from(connections))[0]).toMatchObject({
      status: "error",
      lastError: "Shopify stopped accepting HUI's access. Open HUI from Apps in your Shopify admin to reconnect.",
    });
  });

  it("an AI failure keeps the deterministic items", async () => {
    const run = await auditRun([{ code: "MISSING_CANONICAL", url: `${ORIGIN}/p1/` }]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await propose(run, { ai: { propose: async () => { throw new Error("sk-secret"); } } });
    expect(res.ai).toBe("error");
    expect(await items()).toHaveLength(1);
    expect(warn.mock.calls.flat().join(" ")).not.toContain("sk-secret");
    warn.mockRestore();
  });
});

describe("connection", () => {
  it("a rejected WordPress login marks the connection and stops", async () => {
    const { ConnectorError } = await import("@/lib/connectors/types");
    await db.insert(connections).values({ siteId, platform: "wordpress", status: "active", wpUrl: ORIGIN, wpUser: "u", secretEnc: "x", capabilities: [] });
    const run = await auditRun([{ code: "MISSING_CANONICAL", url: `${ORIGIN}/p1/` }, { code: "MISSING_CANONICAL", url: `${ORIGIN}/p2/` }]);
    const connector = fake();
    connector.read = vi.fn(async () => {
      throw new ConnectorError("nope", { authFailed: true });
    });
    await propose(run, { connector });
    const [conn] = await db.select().from(connections);
    expect(conn.status).toBe("error");
    expect(connector.read).toHaveBeenCalledTimes(1);
    expect(await items()).toEqual([]);
  });

  it("the WordPress connector throws on a rejected login during read; nothing after it is auto-approved", async () => {
    const wp = fakeWordPress({ origin: ORIGIN });
    wp.addPost({ id: 2, slug: "p2" });
    const status = { pluginVersion: "1.1.0", seoPlugin: "yoast" as const, canManageOptions: true };
    const real = wordpressConnector(
      { wpUrl: ORIGIN, wpUser: wp.user, password: "wrong password", ...status, capabilities: capabilitiesFor(status) },
      wp.fetch,
    );
    // The real read with a revoked password throws (it is not an ok:false result).
    await expect(real.read("canonical", { url: `${ORIGIN}/p2/`, objectType: "post", objectId: 2 })).rejects.toMatchObject({ authFailed: true });

    await db.insert(connections).values({ siteId, platform: "wordpress", status: "active", wpUrl: ORIGIN, wpUser: "u", secretEnc: "x", capabilities: [] });
    await db.insert(siteSettings).values({ siteId, autoTypes: ["canonical"] });
    const run = await auditRun([{ code: "MISSING_CANONICAL", url: `${ORIGIN}/p1/` }, { code: "MISSING_CANONICAL", url: `${ORIGIN}/p2/` }]);
    let reads = 0;
    const connector: Connector = {
      platform: "wordpress",
      supports: () => true,
      resolve: async (url) => ({ url, objectType: "post", objectId: url.endsWith("/p1/") ? 1 : 2 }),
      // p1 reads fine; p2 goes through the real connector with the revoked password.
      read: async (type, target) => (++reads === 1 ? { ok: true, value: null } : real.read(type, target)),
    };
    await propose(run, { connector });
    const rows = await items();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "pending", auto: false });
    expect(enqueue).not.toHaveBeenCalled();
    expect((await db.select().from(connections))[0].status).toBe("error");
  });
});
