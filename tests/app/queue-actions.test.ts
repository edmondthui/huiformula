import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { connectionAuthMessage } from "@/lib/connectors/platform-copy";
import { ConnectorError, type Connector } from "@/lib/connectors/types";
import type { Db } from "@/lib/db/client";
import { changeItems, connections, runs, shopifyInstallations, sites } from "@/lib/db/schema";
import { upsertProposal, type ProposalDraft } from "@/lib/queue/items";
import { createTestDb } from "../helpers/db";

const state = vi.hoisted(() => ({
  db: null as unknown,
  user: null as { id: string; email: string; emailVerified: boolean } | null,
  connector: null as unknown,
}));
const trigger = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db/client", () => ({ get db() { return state.db; } }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: async () => state.user }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw new Error(`REDIRECT:${to}`); },
  notFound: () => { throw new Error("NOT_FOUND"); },
}));
vi.mock("@trigger.dev/sdk", () => ({
  idempotencyKeys: { create: async (k: string) => `key(${k})` },
  tasks: { trigger },
}));
vi.mock("@/lib/connectors/registry", () => ({
  connectorForSite: async () => {
    if (state.connector instanceof Error) throw state.connector;
    return state.connector;
  },
}));

import { approve, bulkApproveType, markItemDone, proposeNow, refresh, reject, undo } from "@/app/(app)/sites/[siteId]/queue/actions";

let db: Db;
let siteId: string;
let otherSiteId: string;
const row = async (id: string) => (await db.select().from(changeItems).where(eq(changeItems.id, id)))[0];
const seen = async (id: string) => (await row(id)).updatedAt.getTime();
const seenList = async (...ids: string[]) => Promise.all(ids.map(async (id) => ({ id, at: await seen(id) })));
const queue = (q: string, filters = "") => `REDIRECT:/sites/${siteId}/queue?${filters}q=${q}`;

async function make(over: Partial<ProposalDraft> = {}): Promise<string> {
  const res = await upsertProposal(db, {
    siteId,
    type: "seo_title",
    target: { url: "https://example.com/a/", objectType: "post", objectId: 1 },
    currentValue: "Old",
    proposedValue: "New title here",
    reason: "r",
    mode: "wordpress",
    ...over,
  });
  if (!("id" in res)) throw new Error("skipped");
  return res.id;
}

beforeEach(async () => {
  process.env.HUI_BETA_EMAILS = "beta@example.com";
  trigger.mockReset();
  trigger.mockResolvedValue({ id: "run_1" });
  db = await createTestDb();
  state.db = db;
  state.user = { id: "acct", email: "beta@example.com", emailVerified: true };
  state.connector = null;
  const [s, o] = await db
    .insert(sites)
    .values([
      { accountId: "acct", url: "https://example.com", domain: "example.com" },
      { accountId: "intruder", url: "https://other.example", domain: "other.example" },
    ])
    .returning();
  siteId = s.id;
  otherSiteId = o.id;
});

describe("approve", () => {
  it("approves a WordPress item and enqueues its apply with the item's key, one at a time per site", async () => {
    const id = await make();
    await expect(approve(siteId, id, await seen(id))).rejects.toThrow(queue("applying"));
    const r = await row(id);
    expect(r.status).toBe("approved");
    expect(trigger).toHaveBeenCalledWith(
      "change-item",
      { itemId: id, action: "apply" },
      { idempotencyKey: `key(change:${id}:apply:${r.updatedAt.getTime()})`, concurrencyKey: siteId },
    );
  });

  it("keeps the queue's filters in the redirect", async () => {
    const id = await make();
    await expect(approve(siteId, id, await seen(id), undefined, { type: "seo_title", status: "pending" })).rejects.toThrow(
      queue("applying", "type=seo_title&status=pending&"),
    );
    // Unknown filter values are dropped.
    const id2 = await make({ target: { url: "https://example.com/b/", objectType: "post", objectId: 2 } });
    await expect(approve(siteId, id2, await seen(id2), undefined, { type: "<x>", status: "nope" })).rejects.toThrow(queue("applying"));
  });

  it("approves a manual item without enqueueing anything", async () => {
    const id = await make({ mode: "manual" });
    await expect(approve(siteId, id, await seen(id))).rejects.toThrow(queue("approved"));
    expect(trigger).not.toHaveBeenCalled();
  });

  it("an edited value is sanitized; one the sanitizer refuses approves nothing", async () => {
    const id = await make();
    await expect(approve(siteId, id, await seen(id), "<b>Edited</b> title")).rejects.toThrow(queue("applying"));
    expect((await row(id)).proposedValue).toBe("Edited title");
    const id2 = await make({ target: { url: "https://example.com/b/", objectType: "post", objectId: 2 } });
    await expect(approve(siteId, id2, await seen(id2), "x".repeat(301))).rejects.toThrow(queue("too_long"));
    await expect(approve(siteId, id2, await seen(id2), "<script>x</script>")).rejects.toThrow(queue("invalid"));
    await expect(approve(siteId, id2, await seen(id2), " Old ")).rejects.toThrow(queue("unchanged"));
    await expect(approve(siteId, id2, await seen(id2), 42 as unknown as string)).rejects.toThrow(queue("invalid"));
    expect((await row(id2)).status).toBe("pending");
  });

  it("a second approval changes nothing and enqueues nothing", async () => {
    const id = await make();
    await expect(approve(siteId, id, await seen(id))).rejects.toThrow(queue("applying"));
    await expect(approve(siteId, id, await seen(id))).rejects.toThrow(queue("not_allowed"));
    expect(trigger).toHaveBeenCalledTimes(1);
  });

  it("a proposal superseded between render and click approves nothing (C1)", async () => {
    const id = await make();
    const shown = await seen(id);
    await new Promise((r) => setTimeout(r, 5));
    // A later proposal run rewrites the pending value in place.
    expect(await make({ proposedValue: "A title the owner never saw" })).toBe(id);
    await expect(approve(siteId, id, shown)).rejects.toThrow(queue("changed"));
    await expect(approve(siteId, id, shown, "My own edit of it")).rejects.toThrow(queue("changed"));
    expect(await row(id)).toMatchObject({ status: "pending", proposedValue: "A title the owner never saw", approvedAt: null });
    expect(trigger).not.toHaveBeenCalled();
    // A request without (or with a forged) seen value approves nothing either.
    await expect(approve(siteId, id, undefined as never)).rejects.toThrow(queue("changed"));
    await expect(approve(siteId, id, "now" as never)).rejects.toThrow(queue("changed"));
    expect((await row(id)).status).toBe("pending");
    // Looking again (the new value) and approving works.
    await expect(approve(siteId, id, await seen(id))).rejects.toThrow(queue("applying"));
    expect(await row(id)).toMatchObject({ status: "approved", proposedValue: "A title the owner never saw" });
  });

  it("puts the item back to pending when the hand-off fails", async () => {
    const id = await make();
    trigger.mockRejectedValueOnce(new Error("trigger down"));
    await expect(approve(siteId, id, await seen(id))).rejects.toThrow(queue("not_started"));
    expect(await row(id)).toMatchObject({ status: "pending", approvedAt: null, approvedBy: null });
  });

  it("another account's item → 404, nothing changes", async () => {
    const theirs = await make({ siteId: otherSiteId, target: { url: "https://other.example/a/", objectType: "post", objectId: 1 } });
    // Their site id with my session.
    await expect(approve(otherSiteId, theirs, await seen(theirs))).rejects.toThrow("NOT_FOUND");
    // My site id with their item.
    await expect(approve(siteId, theirs, await seen(theirs))).rejects.toThrow("NOT_FOUND");
    await expect(approve(siteId, "not-a-uuid", 1)).rejects.toThrow("NOT_FOUND");
    expect((await row(theirs)).status).toBe("pending");
    expect(trigger).not.toHaveBeenCalled();
  });

  it("non-beta owner goes back to the locked tab; signed-out goes to sign-in", async () => {
    const id = await make();
    state.user = { id: "acct", email: "other@example.com", emailVerified: true };
    await expect(approve(siteId, id, await seen(id))).rejects.toThrow(`REDIRECT:/sites/${siteId}/queue`);
    state.user = null;
    await expect(approve(siteId, id, await seen(id))).rejects.toThrow("REDIRECT:/sign-in");
    expect((await row(id)).status).toBe("pending");
  });
});

describe("reject / bulkApproveType / markItemDone / refresh / undo", () => {
  it("reject", async () => {
    const id = await make();
    await expect(reject(siteId, id)).rejects.toThrow(queue("rejected"));
    expect((await row(id)).status).toBe("rejected");
    await expect(approve(siteId, id, await seen(id))).rejects.toThrow(queue("not_allowed"));
  });

  it("bulk approve enqueues every WordPress item it approved", async () => {
    const a = await make();
    const b = await make({ target: { url: "https://example.com/b/", objectType: "post", objectId: 2 } });
    await make({ type: "meta_description" });
    await expect(bulkApproveType(siteId, "seo_title", await seenList(a, b))).rejects.toThrow(queue("bulk_approved&n=2"));
    expect(trigger).toHaveBeenCalledTimes(2);
    expect(trigger.mock.calls.map((call) => call[1].itemId).sort()).toEqual([a, b].sort());
    await expect(bulkApproveType(siteId, "bogus" as never, [])).rejects.toThrow(queue("invalid"));
    await expect(bulkApproveType(siteId, "seo_title", "x" as never)).rejects.toThrow(queue("invalid"));
    await expect(bulkApproveType(siteId, "seo_title", [{ id: "nope", at: 1 }])).rejects.toThrow(queue("invalid"));
    await expect(bulkApproveType(siteId, "seo_title", [{ id: a, at: "1" as never }])).rejects.toThrow(queue("invalid"));
  });

  it("bulk approve takes only the items the page listed, and only while they are what it showed (C1)", async () => {
    const a = await make();
    const b = await make({ target: { url: "https://example.com/b/", objectType: "post", objectId: 2 } });
    const shown = await seenList(a, b);
    // After the page was rendered: a proposal run rewrites b and adds c.
    await new Promise((r) => setTimeout(r, 5));
    await make({ target: { url: "https://example.com/b/", objectType: "post", objectId: 2 }, proposedValue: "A title nobody saw" });
    const c = await make({ target: { url: "https://example.com/c/", objectType: "post", objectId: 3 } });
    await expect(bulkApproveType(siteId, "seo_title", shown)).rejects.toThrow(queue("bulk_approved&n=1&changed=1"));
    expect((await row(a)).status).toBe("approved");
    expect(await row(b)).toMatchObject({ status: "pending", proposedValue: "A title nobody saw" });
    expect((await row(c)).status).toBe("pending");
    expect(trigger.mock.calls.map((call) => call[1].itemId)).toEqual([a]);
    // Another site's item in the list is never approved.
    const theirs = await make({ siteId: otherSiteId, target: { url: "https://other.example/a/", objectType: "post", objectId: 1 } });
    await expect(bulkApproveType(siteId, "seo_title", await seenList(theirs))).rejects.toThrow(queue("bulk_approved&n=0&changed=1"));
    expect((await row(theirs)).status).toBe("pending");
  });

  it("mark as done for a manual item", async () => {
    const id = await make({ mode: "manual" });
    await expect(markItemDone(siteId, id)).rejects.toThrow(queue("done"));
    expect((await row(id)).markedDoneAt).toBeInstanceOf(Date);
  });

  it("refresh re-reads a stale item through the site's connector", async () => {
    const id = await make();
    await db.update(changeItems).set({ status: "stale" }).where(eq(changeItems.id, id));
    const connector: Connector = {
      platform: "wordpress",
      supports: () => true,
      resolve: vi.fn(),
      read: async () => ({ ok: true, value: "Owner title" }),
    };
    state.connector = connector;
    await expect(refresh(siteId, id)).rejects.toThrow(queue("refreshed"));
    expect(await row(id)).toMatchObject({ status: "pending", currentValue: "Owner title" });
  });

  it("a refresh whose connector can't be built gives a Shopify site Shopify's reconnect copy", async () => {
    const id = await make({ mode: "shopify", target: { url: "https://example.com/products/a", objectType: "product", objectId: 1 } });
    await db.update(changeItems).set({ status: "stale" }).where(eq(changeItems.id, id));
    await db.insert(connections).values({ siteId, platform: "shopify", status: "active", shopDomain: "hui-dev-test.myshopify.com", secretEnc: "", capabilities: [] });
    state.connector = new ConnectorError("rejected", { authFailed: true });
    await expect(refresh(siteId, id)).rejects.toThrow(queue("unreadable"));
    const conn = (await db.select().from(connections).where(eq(connections.siteId, siteId)))[0];
    expect(conn.status).toBe("error");
    expect(conn.lastError).toBe(connectionAuthMessage("shopify"));
  });

  it("undo enqueues an undo for an applied WordPress item", async () => {
    const id = await make();
    await db.update(changeItems).set({ status: "applied", appliedAt: new Date() }).where(eq(changeItems.id, id));
    await expect(undo(siteId, id)).rejects.toThrow(queue("undoing"));
    const r = await row(id);
    expect(trigger).toHaveBeenCalledWith(
      "change-item",
      { itemId: id, action: "undo" },
      { idempotencyKey: `key(change:${id}:undo:${r.updatedAt.getTime()})`, concurrencyKey: siteId },
    );
    trigger.mockClear();
    await expect(undo(siteId, await make({ target: { url: "https://example.com/c/", objectType: "post", objectId: 3 } }))).rejects.toThrow(
      queue("not_allowed"),
    );
    expect(trigger).not.toHaveBeenCalled();
  });
});

describe("a Shopify store without a plan, on an account with no Stripe plan", () => {
  beforeEach(async () => {
    state.user = { id: "acct", email: "merchant@example.com", emailVerified: true };
    await db.insert(shopifyInstallations).values({ shopDomain: "hui-dev-test.myshopify.com", appId: "id", status: "active", installedAt: new Date(), billingStatus: "none" });
    await db.insert(connections).values({ siteId, platform: "shopify", status: "active", shopDomain: "hui-dev-test.myshopify.com", secretEnc: "", capabilities: [] });
  });

  it("undo still works for an item HUI applied", async () => {
    const id = await make({ mode: "shopify", target: { url: "https://example.com/products/a", objectType: "product", objectId: 1 } });
    await db.update(changeItems).set({ status: "applied", appliedAt: new Date() }).where(eq(changeItems.id, id));
    await expect(undo(siteId, id)).rejects.toThrow(queue("undoing"));
    expect(trigger).toHaveBeenCalledWith("change-item", { itemId: id, action: "undo" }, expect.anything());
  });

  it("approving an item is still refused", async () => {
    const id = await make({ mode: "shopify", target: { url: "https://example.com/products/b", objectType: "product", objectId: 2 } });
    await expect(approve(siteId, id, await seen(id))).rejects.toThrow(`REDIRECT:/sites/${siteId}/queue`);
    expect((await row(id)).status).toBe("pending");
    expect(trigger).not.toHaveBeenCalled();
  });

  it("undo still checks the session and the owner", async () => {
    const id = await make();
    state.user = { id: "intruder", email: "merchant@example.com", emailVerified: true };
    await expect(undo(siteId, id)).rejects.toThrow("NOT_FOUND");
    state.user = null;
    await expect(undo(siteId, id)).rejects.toThrow("REDIRECT:/sign-in");
  });
});

describe("a paused site (over the plan's site limit)", () => {
  beforeEach(async () => {
    await db.update(sites).set({ pausedAt: new Date() }).where(eq(sites.id, siteId));
  });

  it("approve, bulk approve, refresh and propose now are refused with q=paused; nothing is enqueued", async () => {
    const id = await make();
    const paused = `REDIRECT:/sites/${siteId}/queue?q=paused`;
    await expect(approve(siteId, id, await seen(id))).rejects.toThrow(paused);
    await expect(bulkApproveType(siteId, "seo_title", await seenList(id))).rejects.toThrow(paused);
    await expect(refresh(siteId, id)).rejects.toThrow(paused);
    await expect(proposeNow(siteId)).rejects.toThrow(paused);
    expect((await row(id)).status).toBe("pending");
    expect(trigger).not.toHaveBeenCalled();
  });

  it("reject stays open", async () => {
    const id = await make();
    await expect(reject(siteId, id)).rejects.toThrow(queue("rejected"));
  });
});

describe("proposeNow (Ruling P3)", () => {
  async function run(type: "daily" | "audit" | "proposal", status: "succeeded" | "failed", at: Date, site = siteId) {
    const [r] = await db
      .insert(runs)
      .values({ siteId: site, type, mode: "paid", tokenBudget: 0, status, startedAt: at, finishedAt: at, enqueuedAt: at })
      .returning();
    return r;
  }
  const ago = (min: number) => new Date(Date.now() - min * 60_000);

  it("enqueues propose-changes on the latest succeeded audit or daily run, keyed for one hour", async () => {
    await run("audit", "succeeded", ago(300));
    const latest = await run("audit", "succeeded", ago(100));
    await run("audit", "failed", ago(5));
    await expect(proposeNow(siteId)).rejects.toThrow(queue("proposing"));
    expect(trigger).toHaveBeenCalledWith(
      "propose-changes",
      { siteId, sourceRunId: latest.id },
      { idempotencyKey: `key(propose:${latest.id}:now)`, idempotencyKeyTTL: "1h" },
    );
  });

  it("at most once an hour per site", async () => {
    await run("audit", "succeeded", ago(300));
    await run("proposal", "succeeded", ago(20));
    await expect(proposeNow(siteId)).rejects.toThrow(queue("propose_recent"));
    expect(trigger).not.toHaveBeenCalled();
    // Another site's recent run doesn't count.
    await db.delete(runs).where(eq(runs.type, "proposal"));
    await run("proposal", "succeeded", ago(20), otherSiteId);
    await expect(proposeNow(siteId)).rejects.toThrow(queue("proposing"));
  });

  it("a source run that just finished (its automatic proposal run is queued) or a queued proposal run blocks it", async () => {
    await run("daily", "succeeded", ago(15));
    await expect(proposeNow(siteId)).rejects.toThrow(queue("propose_recent"));
    await db.delete(runs);
    await run("audit", "succeeded", ago(300));
    await db.insert(runs).values({ siteId, type: "proposal", mode: "paid", tokenBudget: 0, status: "queued" });
    await expect(proposeNow(siteId)).rejects.toThrow(queue("propose_recent"));
    expect(trigger).not.toHaveBeenCalled();
  });

  it("nothing to work from: no enqueue", async () => {
    await run("audit", "succeeded", ago(10), otherSiteId);
    await expect(proposeNow(siteId)).rejects.toThrow(queue("propose_no_run"));
    expect(trigger).not.toHaveBeenCalled();
  });

  it("a failed hand-off says so", async () => {
    await run("audit", "succeeded", ago(70));
    trigger.mockRejectedValueOnce(new Error("down"));
    await expect(proposeNow(siteId)).rejects.toThrow(queue("propose_not_started"));
  });

  it("owner and beta checks", async () => {
    await run("audit", "succeeded", ago(70));
    await expect(proposeNow(otherSiteId)).rejects.toThrow("NOT_FOUND");
    state.user = { id: "acct", email: "notbeta@example.com", emailVerified: true };
    await expect(proposeNow(siteId)).rejects.toThrow(`REDIRECT:/sites/${siteId}/queue`);
    state.user = null;
    await expect(proposeNow(siteId)).rejects.toThrow(/REDIRECT:\/sign-in/);
    expect(trigger).not.toHaveBeenCalled();
  });
});

describe("a paused site (over the plan's site limit)", () => {
  beforeEach(async () => {
    await db.update(sites).set({ pausedAt: new Date() }).where(eq(sites.id, siteId));
  });

  it("approve, bulk approve, refresh and propose now are refused with q=paused; nothing is enqueued", async () => {
    const id = await make();
    const paused = `REDIRECT:/sites/${siteId}/queue?q=paused`;
    await expect(approve(siteId, id, await seen(id))).rejects.toThrow(paused);
    await expect(bulkApproveType(siteId, "seo_title", await seenList(id))).rejects.toThrow(paused);
    await expect(refresh(siteId, id)).rejects.toThrow(paused);
    await expect(proposeNow(siteId)).rejects.toThrow(paused);
    expect((await row(id)).status).toBe("pending");
    expect(trigger).not.toHaveBeenCalled();
  });

  it("reject stays open", async () => {
    const id = await make();
    await expect(reject(siteId, id)).rejects.toThrow(queue("rejected"));
  });
});
