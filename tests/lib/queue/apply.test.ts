import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectorError, type Connector, type ReadResult } from "@/lib/connectors/types";
import { capabilitiesFor, wordpressConnector, type WordPressConn } from "@/lib/connectors/wordpress";
import { encryptSecret } from "@/lib/crypto/secrets";
import type { Db } from "@/lib/db/client";
import { SHOPIFY_PLAN_NEEDED_MESSAGE } from "@/lib/billing/shopify-billing";
import { SHOPIFY_MOVE_PLAN_MESSAGE } from "@/lib/connectors/platform-copy";
import { shopifyCapabilities, shopifyConnector } from "@/lib/connectors/shopify";
import { shopifyClient } from "@/lib/connectors/shopify-client";
import { changeItems, connections, shopifyInstallations, shopifyPlanRemainders, sites, subscriptions, user } from "@/lib/db/schema";
import { abandonChangeItem, applyItem, PAUSED_ITEM_MESSAGE, UNDO_CHANGED_MESSAGE, undoItem } from "@/lib/queue/apply";
import { approveItem, refreshItem, rejectItem, requestUndo, upsertProposal, type ProposalDraft } from "@/lib/queue/items";
import type { ChangeTarget } from "@/lib/queue/types";
import { createTestDb } from "../../helpers/db";
import { fakeShopify } from "../../helpers/fake-shopify";
import { fakeWordPress, type FakeWordPress } from "../../helpers/fake-wp";

let db: Db;
let siteId: string;
let wp: FakeWordPress;
let c: Connector;
const now = () => new Date("2026-12-14T10:00:00Z");

const item = async (id: string) => (await db.select().from(changeItems).where(eq(changeItems.id, id)))[0];
const connection = async () => (await db.select().from(connections))[0];
const target = (id: number): ChangeTarget => {
  const post = wp.state.posts.get(id)!;
  return { url: wp.linkOf(post), objectType: post.type, objectId: id };
};

async function approved(over: Partial<ProposalDraft> = {}): Promise<string> {
  const res = await upsertProposal(db, {
    siteId,
    type: "seo_title",
    target: target(11),
    currentValue: "Old title",
    proposedValue: "Best burr grinders for 2026",
    reason: "Too short.",
    mode: "wordpress",
    ...over,
  });
  if (!("id" in res)) throw new Error(`skipped: ${res.skipped}`);
  expect(await approveItem(db, res.id, "acct")).toBe(true);
  return res.id;
}

async function rejects(p: Promise<unknown>): Promise<ConnectorError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ConnectorError);
    return err as ConnectorError;
  }
  throw new Error("expected a ConnectorError");
}

beforeEach(async () => {
  vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
  db = await createTestDb();
  const [site] = await db
    .insert(sites)
    .values({ accountId: "acct", url: "https://shop.example/", domain: "shop.example" })
    .returning();
  siteId = site.id;
  wp = fakeWordPress();
  wp.addPost({ id: 11, slug: "old-grinders" });
  wp.state.meta.set(11, { seo_title: "Old title", meta_description: null, canonical: null, noindex: null, jsonld: null });
  const status = { pluginVersion: "1.1.0", seoPlugin: "yoast" as const, canManageOptions: true };
  const conn: WordPressConn = { wpUrl: wp.origin, wpUser: wp.user, password: wp.password, ...status, capabilities: capabilitiesFor(status) };
  await db.insert(connections).values({
    siteId,
    platform: "wordpress",
    status: "active",
    wpUrl: wp.origin,
    wpUser: wp.user,
    secretEnc: encryptSecret(wp.password),
    pluginVersion: "1.1.0",
    seoPlugin: "yoast",
    capabilities: conn.capabilities,
  });
  c = wordpressConnector(conn, wp.fetch);
});

describe("applyItem", () => {
  it("writes the approved value, reads it back and records the before and after values", async () => {
    const id = await approved();
    expect(await applyItem(db, id, c, now)).toBe("applied");
    expect(wp.state.meta.get(11)!.seo_title).toBe("Best burr grinders for 2026");
    expect(await item(id)).toMatchObject({
      status: "applied",
      preChangeValue: "Old title",
      appliedValue: "Best burr grinders for 2026",
      appliedAt: now(),
      error: null,
    });
  });

  it("approving twice applies once", async () => {
    const id = await approved();
    expect(await approveItem(db, id, "acct")).toBe(false);
    const results = await Promise.all([applyItem(db, id, c, now), applyItem(db, id, c, now)]);
    expect(results.sort()).toEqual(["applied", "skipped"]);
    expect(await applyItem(db, id, c, now)).toBe("skipped");
    expect(wp.writes()).toHaveLength(1);
  });

  it("Review Focus 1: the owner edited the post after HUI proposed → stale, nothing written", async () => {
    const id = await approved();
    wp.state.meta.get(11)!.seo_title = "Owner's own title";
    expect(await applyItem(db, id, c, now)).toBe("stale");
    expect(wp.writes()).toHaveLength(0);
    expect(wp.state.meta.get(11)!.seo_title).toBe("Owner's own title");
    expect(await item(id)).toMatchObject({ status: "stale", appliedAt: null, preChangeValue: null });
  });

  it("only applies approved WordPress items", async () => {
    const pending = await upsertProposal(db, {
      siteId,
      type: "seo_title",
      target: target(11),
      currentValue: "Old title",
      proposedValue: "X title",
      reason: "r",
      mode: "manual",
    });
    if (!("id" in pending)) throw new Error("skipped");
    expect(await applyItem(db, pending.id, c, now)).toBe("skipped");
    await approveItem(db, pending.id, "acct");
    expect(await applyItem(db, pending.id, c, now)).toBe("skipped");
    expect(wp.writes()).toHaveLength(0);
  });

  it("Review Focus 5: a WordPress 502 on the write is re-thrown; the claim is kept and the retry reclaims", async () => {
    const id = await approved();
    wp.setIntercept((call) => (call.method === "POST" ? new Response("Bad Gateway", { status: 502 }) : undefined));
    const err = await rejects(applyItem(db, id, c, now));
    expect(err.transient).toBe(true);
    // The write may have landed: still claimed, so it can't be rejected during the backoff.
    expect(await item(id)).toMatchObject({ status: "approved", appliedAt: now(), preChangeValue: "Old title" });
    expect(await rejectItem(db, id)).toBe(false);
    // The retry (attempt 2) goes through.
    wp.setIntercept(null);
    expect(await applyItem(db, id, c, now)).toBe("skipped");
    expect(await applyItem(db, id, c, now, { reclaim: true })).toBe("applied");
  });

  it("a 502 before anything was written releases the claim (the owner may still reject)", async () => {
    const id = await approved();
    wp.setIntercept(() => new Response("Bad Gateway", { status: 502 }));
    expect((await rejects(applyItem(db, id, c, now))).transient).toBe(true);
    expect(await item(id)).toMatchObject({ status: "approved", appliedAt: null });
    expect(wp.writes()).toHaveLength(0);
    wp.setIntercept(null);
    expect(await applyItem(db, id, c, now)).toBe("applied");
  });

  it("Review Focus 5: a revoked password → failed with plain copy, connection marked error, no throw", async () => {
    const id = await approved();
    wp.setIntercept(() => wp.wpError(401, "incorrect_password", "The provided password is an invalid application password."));
    expect(await applyItem(db, id, c, now)).toBe("failed");
    const row = await item(id);
    expect(row.status).toBe("failed");
    expect(row.error).toBe("WordPress stopped accepting HUI's password. Connect WordPress again in Settings, then Refresh this item.");
    expect(row.error).not.toContain(wp.password);
    expect(await connection()).toMatchObject({ status: "error" });
    expect((await connection()).lastError).toContain("WordPress didn't accept");
  });

  it("a firewall's 403 block page fails the item with the firewall copy and leaves the connection working (M3)", async () => {
    const id = await approved();
    wp.setIntercept(() => new Response("<html><title>Access denied</title></html>", { status: 403, headers: { "content-type": "text/html" } }));
    expect(await applyItem(db, id, c, now)).toBe("failed");
    const row = await item(id);
    expect(row.error).toContain("A firewall or security plugin may be blocking HUI.");
    expect(await connection()).toMatchObject({ status: "active", lastError: null });
    expect(wp.state.meta.get(11)!.seo_title).toBe("Old title");
  });

  it("a read that is not ok (e.g. the section is gone) fails the item with that reason", async () => {
    const post = wp.state.posts.get(11)!;
    post.content = "<!-- wp:paragraph -->\n<p>Intro only.</p>\n<!-- /wp:paragraph -->";
    const id = await approved({
      type: "content_edit",
      target: { ...target(11), sectionHeading: "Care" },
      currentValue: "<p>Clean it weekly.</p>",
      proposedValue: "<p>Brush the burrs.</p>",
    });
    expect(await applyItem(db, id, c, now)).toBe("failed");
    const row = await item(id);
    expect(row.status).toBe("failed");
    expect(row.error).toMatch(/\S/);
    expect(wp.writes()).toHaveLength(0);
  });

  it("fails without writing when WordPress is no longer connected (manual connector)", async () => {
    const id = await approved();
    const manual: Connector = { platform: "manual", supports: () => true, resolve: vi.fn(), read: vi.fn() };
    expect(await applyItem(db, id, manual, now)).toBe("failed");
    expect((await item(id)).error).toBe("WordPress isn't connected any more. Connect it in Settings, then Refresh this item.");
    expect(manual.read).not.toHaveBeenCalled();
  });
});

/** A scripted connector for write outcomes the fake WordPress doesn't produce. */
function scripted(opts: {
  platform?: "wordpress" | "shopify";
  reads: (ReadResult | Error)[];
  write?: (value: string | null) => Promise<{ note: string | null } | void>;
}): Connector & { writes: (string | null)[] } {
  const writes: (string | null)[] = [];
  return {
    platform: opts.platform ?? "wordpress",
    writes,
    supports: () => true,
    resolve: async (url) => ({ url, objectType: null, objectId: null }),
    read: async () => {
      const next = opts.reads.shift();
      if (!next) throw new Error("unexpected read");
      if (next instanceof Error) throw next;
      return next;
    },
    write: async (_type, _target, value) => {
      writes.push(value);
      return opts.write?.(value);
    },
  };
}
const ok = (value: string | null): ReadResult => ({ ok: true, value });

/** The site is linked to a store; `billingStatus` is what the Partner API last said about its HUI plan. */
async function linkStore(billingStatus: "active" | "none") {
  await db.insert(shopifyInstallations).values({
    shopDomain: "hui-dev-test.myshopify.com",
    shopGid: "gid://shopify/Shop/1",
    appId: "fake-client-id",
    status: "active",
    installedAt: new Date("2026-12-01T00:00:00Z"),
    billingStatus,
  });
  await db.update(connections).set({ platform: "shopify", shopDomain: "hui-dev-test.myshopify.com", wpUrl: "", wpUser: "", secretEnc: "" });
}

describe("applyItem on Shopify", () => {
  const shopifyTarget: ChangeTarget = { url: "https://shop.example/products/mug", objectType: "product", objectId: 5 };
  beforeEach(async () => {
    await linkStore("active");
  });

  it("applies a shopify-mode item through a shopify connector", async () => {
    const id = await approved({ mode: "shopify", target: shopifyTarget });
    const shopify = scripted({ platform: "shopify", reads: [ok("Old title"), ok("Best burr grinders for 2026")] });
    expect(await applyItem(db, id, shopify, now)).toBe("applied");
    expect(shopify.writes).toEqual(["Best burr grinders for 2026"]);
    expect(await item(id)).toMatchObject({ status: "applied", mode: "shopify", preChangeValue: "Old title" });
  });

  it("a shopify-mode item is not applied by a wordpress connector", async () => {
    const id = await approved({ mode: "shopify", target: shopifyTarget });
    const wordpressConn = scripted({ platform: "wordpress", reads: [] });
    expect(await applyItem(db, id, wordpressConn, now)).toBe("failed");
    expect(wordpressConn.writes).toEqual([]);
    expect((await item(id)).error).toBe("Shopify isn't connected any more. Open HUI from Apps in your Shopify admin to reconnect, then Refresh this item.");
  });

  it("a wordpress-mode item is not applied by a shopify connector", async () => {
    const id = await approved();
    const shopify = scripted({ platform: "shopify", reads: [] });
    expect(await applyItem(db, id, shopify, now)).toBe("failed");
    expect(shopify.writes).toEqual([]);
  });

  it("auth failure on a shopify item uses the Shopify reconnect copy", async () => {
    const id = await approved({ mode: "shopify", target: shopifyTarget });
    const shopify = scripted({ platform: "shopify", reads: [new ConnectorError("denied", { authFailed: true })] });
    expect(await applyItem(db, id, shopify, now)).toBe("failed");
    expect((await item(id)).error).toBe(
      "Shopify stopped accepting HUI's access. Open HUI from Apps in your Shopify admin to reconnect, then Refresh this item.",
    );
    expect(await connection()).toMatchObject({
      status: "error",
      lastError: "Shopify stopped accepting HUI's access. Open HUI from Apps in your Shopify admin to reconnect.",
    });
  });

  it("undoes a shopify item through a shopify connector", async () => {
    const id = await approved({ mode: "shopify", target: shopifyTarget });
    await applyItem(db, id, scripted({ platform: "shopify", reads: [ok("Old title"), ok("Best burr grinders for 2026")] }), now);
    expect(await requestUndo(db, id)).toBe(true);
    const shopify = scripted({ platform: "shopify", reads: [ok("Best burr grinders for 2026"), ok("Old title")] });
    expect(await undoItem(db, id, shopify, now)).toBe("rolled_back");
    expect(shopify.writes).toEqual(["Old title"]);
  });
});

describe("applyItem with scripted outcomes", () => {
  it("stores the connector's note on the applied item", async () => {
    const id = await approved({ type: "robots_txt", target: { url: "https://shop.example/", objectType: "site", objectId: null }, currentValue: null, proposedValue: "User-agent: *\nAllow: /" });
    const note = "Saved, but WordPress isn't serving it yet. Check robots.txt on your site.";
    const conn = scripted({ reads: [ok(null), ok("User-agent: *\nAllow: /")], write: async () => ({ note }) });
    expect(await applyItem(db, id, conn, now)).toBe("applied");
    expect(await item(id)).toMatchObject({ status: "applied", error: note, preChangeValue: null });
  });

  it("a failed write that left a known value says what is live now", async () => {
    const id = await approved({ type: "slug_change", currentValue: "old-grinders", proposedValue: "best-burr-grinders" });
    const conn = scripted({
      reads: [ok("old-grinders")],
      write: async () => {
        throw new ConnectorError("HUI changed the address but could not save the redirect.", { liveValue: "best-burr-grinders" });
      },
    });
    expect(await applyItem(db, id, conn, now)).toBe("failed");
    const row = await item(id);
    expect(row.status).toBe("failed");
    expect(row.error).toBe("HUI changed the address but could not save the redirect. Live on your site now: best-burr-grinders");
    expect(row.preChangeValue).toBe("old-grinders");
  });

  it("a read-back that differs from what was sent fails the item", async () => {
    const id = await approved();
    const conn = scripted({ reads: [ok("Old title"), ok("Something else")] });
    expect(await applyItem(db, id, conn, now)).toBe("failed");
    expect((await item(id)).error).toBe(
      "WordPress saved something different from what HUI sent. Live on your site now: Something else",
    );
  });

  it("a retry after the write landed (read-back timed out) finds the value live and marks it applied", async () => {
    const id = await approved();
    const conn = scripted({
      reads: [ok("Old title"), new ConnectorError("timeout", { transient: true }), ok("Best burr grinders for 2026")],
    });
    await rejects(applyItem(db, id, conn, now));
    expect(await rejectItem(db, id)).toBe(false);
    expect((await item(id)).preChangeValue).toBe("Old title");
    expect(await applyItem(db, id, conn, now, { reclaim: true })).toBe("applied");
    expect(conn.writes).toHaveLength(1);
    expect(await item(id)).toMatchObject({ status: "applied", preChangeValue: "Old title", appliedValue: "Best burr grinders for 2026" });
  });

  it("a later attempt reclaims an item a crashed attempt had claimed", async () => {
    const id = await approved();
    await db.update(changeItems).set({ appliedAt: new Date("2026-12-14T09:59:00Z") }).where(eq(changeItems.id, id));
    const conn = scripted({ reads: [ok("Old title"), ok("Best burr grinders for 2026")] });
    expect(await applyItem(db, id, conn, now)).toBe("skipped");
    expect(await applyItem(db, id, conn, now, { reclaim: true })).toBe("applied");
  });
});

describe("undoItem", () => {
  it("writes the pre-change value back → rolled_back", async () => {
    const id = await approved();
    await applyItem(db, id, c, now);
    expect(await requestUndo(db, id)).toBe(true);
    expect(await undoItem(db, id, c, now)).toBe("rolled_back");
    expect(wp.state.meta.get(11)!.seo_title).toBe("Old title");
    expect(await item(id)).toMatchObject({ status: "rolled_back", rolledBackAt: now() });
    expect(await undoItem(db, id, c, now)).toBe("skipped");
  });

  it("restores null (nothing set) when that was the value before", async () => {
    wp.state.meta.get(11)!.meta_description = null;
    const id = await approved({ type: "meta_description", currentValue: null, proposedValue: "A clear description of the best burr grinders." });
    expect(await applyItem(db, id, c, now)).toBe("applied");
    expect(await undoItem(db, id, c, now)).toBe("rolled_back");
    expect(wp.state.meta.get(11)!.meta_description).toBeNull();
  });

  it("Review Focus 1: the owner edited it after HUI applied → not undone, stays applied with the copy", async () => {
    const id = await approved();
    await applyItem(db, id, c, now);
    const writes = wp.writes().length;
    wp.state.meta.get(11)!.seo_title = "Owner changed it again";
    expect(await undoItem(db, id, c, now)).toBe("changed");
    expect(wp.writes()).toHaveLength(writes);
    expect(wp.state.meta.get(11)!.seo_title).toBe("Owner changed it again");
    expect(await item(id)).toMatchObject({ status: "applied", error: UNDO_CHANGED_MESSAGE });
    expect(UNDO_CHANGED_MESSAGE).toBe("Changed since HUI applied it; not undone.");
  });

  it("slug_change undo restores the slug and removes the redirect", async () => {
    wp.state.redirects.set("/other", "https://shop.example/somewhere/");
    const id = await approved({ type: "slug_change", currentValue: "old-grinders", proposedValue: "best-burr-grinders" });
    expect(await applyItem(db, id, c, now)).toBe("applied");
    expect(wp.state.posts.get(11)!.slug).toBe("best-burr-grinders");
    expect(wp.state.redirects.get("/old-grinders")).toBe("https://shop.example/best-burr-grinders/");
    expect(await undoItem(db, id, c, now)).toBe("rolled_back");
    expect(wp.state.posts.get(11)!.slug).toBe("old-grinders");
    expect([...wp.state.redirects.keys()]).toEqual(["/other"]);
  });

  it("a 502 during undo is re-thrown; a revoked password keeps it applied and marks the connection", async () => {
    const id = await approved();
    await applyItem(db, id, c, now);
    wp.setIntercept((call) => (call.method === "POST" ? new Response("Bad Gateway", { status: 502 }) : undefined));
    expect((await rejects(undoItem(db, id, c, now))).transient).toBe(true);
    expect((await item(id)).status).toBe("applied");
    wp.setIntercept(() => wp.wpError(401, "incorrect_password", "no"));
    expect(await undoItem(db, id, c, now)).toBe("failed");
    expect(await item(id)).toMatchObject({ status: "applied" });
    expect((await item(id)).error).toContain("Connect WordPress again");
    expect((await connection()).status).toBe("error");
  });
});

describe("abandonChangeItem (retries exhausted)", () => {
  it("fails an apply that never finished, and notes an undo that never finished", async () => {
    const id = await approved();
    await abandonChangeItem(db, id, "apply", now);
    expect(await item(id)).toMatchObject({ status: "failed", appliedAt: null });
    expect((await item(id)).error).toMatch(/Refresh/);

    const id2 = await approved({ target: { ...target(11), url: target(11).url }, type: "meta_description", currentValue: null, proposedValue: "A description long enough." });
    await applyItem(db, id2, c, now);
    await abandonChangeItem(db, id2, "undo", now);
    expect(await item(id2)).toMatchObject({ status: "applied" });
    expect((await item(id2)).error).toMatch(/undo/i);
  });
});

describe("paused sites (over the plan's site limit)", () => {
  const pause = (at: Date | null) => db.update(sites).set({ pausedAt: at }).where(eq(sites.id, siteId));

  it("an apply queued before the pause is refused: nothing read or written, back to pending with the reason", async () => {
    const id = await approved();
    await pause(new Date("2026-12-14T09:00:00Z"));
    expect(await applyItem(db, id, c, now)).toBe("paused");
    expect(wp.calls).toHaveLength(0);
    expect(wp.state.meta.get(11)!.seo_title).toBe("Old title");
    expect(await item(id)).toMatchObject({
      status: "pending",
      appliedAt: null,
      approvedBy: null,
      approvedAt: null,
      error: PAUSED_ITEM_MESSAGE,
    });
    // A second delivery of the same task does nothing.
    expect(await applyItem(db, id, c, now)).toBe("skipped");
    expect(await applyItem(db, id, c, now, { reclaim: true })).toBe("skipped");
    expect(wp.calls).toHaveLength(0);
  });

  it("a retry whose earlier attempt never wrote is refused too", async () => {
    const id = await approved();
    await pause(new Date("2026-12-14T09:00:00Z"));
    expect(await applyItem(db, id, c, now, { reclaim: true })).toBe("paused");
    expect(wp.writes()).toHaveLength(0);
    expect((await item(id)).status).toBe("pending");
  });

  it("a retry whose earlier attempt may have written finishes (HUI's value may already be live)", async () => {
    const id = await approved();
    wp.setIntercept((call) => (call.method === "POST" ? new Response("Bad Gateway", { status: 502 }) : undefined));
    await rejects(applyItem(db, id, c, now));
    wp.setIntercept(null);
    await pause(new Date("2026-12-14T09:00:00Z"));
    expect(await applyItem(db, id, c, now, { reclaim: true })).toBe("applied");
  });

  it("after unpause, approving again applies it", async () => {
    const id = await approved();
    await pause(new Date("2026-12-14T09:00:00Z"));
    expect(await applyItem(db, id, c, now)).toBe("paused");
    await pause(null);
    expect(await approveItem(db, id, "acct")).toBe(true);
    expect((await item(id)).error).toBeNull();
    expect(await applyItem(db, id, c, now)).toBe("applied");
    expect(wp.state.meta.get(11)!.seo_title).toBe("Best burr grinders for 2026");
  });

  it("an undo still runs on a paused site (it puts the owner's earlier value back)", async () => {
    const id = await approved();
    expect(await applyItem(db, id, c, now)).toBe("applied");
    await pause(new Date("2026-12-14T09:00:00Z"));
    expect(await requestUndo(db, id)).toBe(true);
    expect(await undoItem(db, id, c, now)).toBe("rolled_back");
    expect(wp.state.meta.get(11)!.seo_title).toBe("Old title");
  });

  it("the reason is plain", () => {
    expect(PAUSED_ITEM_MESSAGE).toBe("Paused: this site is over your plan's site limit. Approve it again once your plan allows it.");
  });
});

describe("the Shopify plan gate", () => {
  const SHOP = "hui-dev-test.myshopify.com";
  const mugTarget: ChangeTarget = { url: "https://hui-dev-test.example/products/mug", objectType: "product", objectId: 5 };
  let shop: ReturnType<typeof fakeShopify>;
  let store: Connector;

  beforeEach(async () => {
    await db.insert(user).values({ id: "acct", name: "A", email: "a@x.com", emailVerified: true });
    await linkStore("none");
    shop = fakeShopify();
    shop.addObject({ type: "product", id: 5, handle: "mug", metafields: { "global.title_tag": "Old title" } });
    const scopes = ["write_products", "write_content", "write_files"];
    store = shopifyConnector(
      { shopDomain: SHOP, primaryHost: "hui-dev-test.example", shopName: "HUI Dev Test", scopes, capabilities: shopifyCapabilities(scopes) },
      shopifyClient({ shopDomain: SHOP, getToken: async () => shop.store.accessToken, fetch: shop.fetch, sleep: async () => undefined }),
    );
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("an unpaid store's approved item is not applied and Shopify is never called", async () => {
    const id = await approved({ mode: "shopify", target: mugTarget });
    expect(await applyItem(db, id, store, now)).toBe("failed");
    expect(shop.calls).toEqual([]);
    expect(await item(id)).toMatchObject({ status: "failed", error: SHOPIFY_PLAN_NEEDED_MESSAGE, appliedAt: null });
    expect(shop.store.objects.get("gid://shopify/Product/5")!.metafields["global.title_tag"]).toBe("Old title");
  });

  it("it applies after the plan becomes active and the owner refreshes the item", async () => {
    const id = await approved({ mode: "shopify", target: mugTarget });
    expect(await applyItem(db, id, store, now)).toBe("failed");
    await db.update(shopifyInstallations).set({ billingStatus: "active", billingPlan: "starter" });
    expect(await refreshItem(db, id, store)).toBe("pending");
    expect(await approveItem(db, id, "acct")).toBe(true);
    expect(await applyItem(db, id, store, now)).toBe("applied");
    expect(shop.store.objects.get("gid://shopify/Product/5")!.metafields["global.title_tag"]).toBe("Best burr grinders for 2026");
  });

  it("a card-billed account's Shopify item fails with the move-plan copy and Shopify is never called", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "agency", interval: "month" });
    const id = await approved({ mode: "shopify", target: mugTarget });
    expect(await applyItem(db, id, store, now)).toBe("failed");
    expect(shop.calls).toEqual([]);
    expect(await item(id)).toMatchObject({ status: "failed", error: SHOPIFY_MOVE_PLAN_MESSAGE, appliedAt: null });
    expect(SHOPIFY_MOVE_PLAN_MESSAGE).toBe("Your plan is billed by card. Move it to Shopify in Settings to apply this, then Refresh this item.");
  });

  it("during a remainder an approved item for the uninstalled store is not applied and Shopify is never called", async () => {
    // The billing store was removed: the account keeps Pro to the cycle end, but nothing is written to that store.
    await db.insert(shopifyPlanRemainders).values({ accountId: "acct", shopDomain: SHOP, plan: "pro", interval: "month", endsAt: new Date(Date.now() + 20 * 86_400_000) });
    await db.update(shopifyInstallations).set({ status: "uninstalled", accessEnc: "" });
    await db.update(connections).set({ status: "disconnected", capabilities: [] });
    const id = await approved({ mode: "shopify", target: mugTarget });
    expect(await applyItem(db, id, store, now)).toBe("failed");
    expect(shop.calls).toEqual([]);
    expect(await item(id)).toMatchObject({ status: "failed", appliedAt: null });
    expect(shop.store.objects.get("gid://shopify/Product/5")!.metafields["global.title_tag"]).toBe("Old title");
  });

  it("a beta owner writes without a store plan", async () => {
    vi.stubEnv("HUI_BETA_EMAILS", "a@x.com");
    const id = await approved({ mode: "shopify", target: mugTarget });
    expect(await applyItem(db, id, store, now)).toBe("applied");
  });

  it("an unpaid store can still undo an item HUI applied earlier", async () => {
    await db.update(shopifyInstallations).set({ billingStatus: "active" });
    const id = await approved({ mode: "shopify", target: mugTarget });
    expect(await applyItem(db, id, store, now)).toBe("applied");
    await db.update(shopifyInstallations).set({ billingStatus: "none" });
    expect(await requestUndo(db, id)).toBe(true);
    expect(await undoItem(db, id, store, now)).toBe("rolled_back");
    expect(shop.store.objects.get("gid://shopify/Product/5")!.metafields["global.title_tag"]).toBe("Old title");
  });
});
