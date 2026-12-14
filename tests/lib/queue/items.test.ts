import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { Connector } from "@/lib/connectors/types";
import type { Db } from "@/lib/db/client";
import { changeItems, sites } from "@/lib/db/schema";
import {
  approveItem,
  bulkApprove,
  markDone,
  refreshItem,
  checkEditedValue,
  rejectItem,
  requestUndo,
  sanitizeEditedValue,
  approvePendingOfType,
  loadSettledTargets,
  settledTargets,
  upsertProposal,
  type ProposalDraft,
} from "@/lib/queue/items";
import type { ChangeTarget, ChangeType } from "@/lib/queue/types";
import { createTestDb } from "../../helpers/db";

let db: Db;
let siteId: string;
let otherSiteId: string;

const page = (id: number): ChangeTarget => ({ url: `https://shop.example/p${id}/`, objectType: "post", objectId: id });
const draft = (over: Partial<ProposalDraft> = {}): ProposalDraft => ({
  siteId,
  type: "seo_title",
  target: page(1),
  currentValue: "Old title",
  proposedValue: "New title",
  reason: "Too short.",
  mode: "wordpress",
  ...over,
});
const item = async (id: string) => (await db.select().from(changeItems).where(eq(changeItems.id, id)))[0];
const all = () => db.select().from(changeItems);
async function insert(id: Promise<{ id: string } | { skipped: string }>): Promise<string> {
  const res = await id;
  if (!("id" in res)) throw new Error(`skipped: ${res.skipped}`);
  return res.id;
}

function readingConnector(value: string | null | { fail: string }): Connector {
  return {
    platform: "wordpress",
    supports: () => true,
    resolve: async (url) => ({ url, objectType: null, objectId: null }),
    read: async () =>
      value !== null && typeof value === "object" ? { ok: false, reason: value.fail, transient: false } : { ok: true, value },
  };
}

beforeEach(async () => {
  db = await createTestDb();
  const [a, b] = await db
    .insert(sites)
    .values([
      { accountId: "acct", url: "https://shop.example/", domain: "shop.example" },
      { accountId: "acct", url: "https://other.example/", domain: "other.example" },
    ])
    .returning();
  siteId = a.id;
  otherSiteId = b.id;
});

describe("upsertProposal", () => {
  it("inserts a pending item with its target key", async () => {
    const id = await insert(upsertProposal(db, draft({ findingCode: "TITLE_LENGTH" })));
    expect(await item(id)).toMatchObject({
      siteId,
      type: "seo_title",
      targetKey: "post:1",
      currentValue: "Old title",
      proposedValue: "New title",
      status: "pending",
      mode: "wordpress",
      findingCode: "TITLE_LENGTH",
    });
  });

  it("skips a proposal that matches the current value once normalised", async () => {
    expect(await upsertProposal(db, draft({ currentValue: "New  title ", proposedValue: "New title" }))).toEqual({
      skipped: "same_as_current",
    });
    expect(await all()).toHaveLength(0);
  });

  it("supersedes: a newer proposal for the same target and type updates the one pending row", async () => {
    const first = await insert(upsertProposal(db, draft()));
    const second = await insert(upsertProposal(db, draft({ proposedValue: "Newer title", reason: "Better." })));
    expect(second).toBe(first);
    const rows = await all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ proposedValue: "Newer title", reason: "Better.", status: "pending" });
    // Another target or another type is its own row.
    await insert(upsertProposal(db, draft({ target: page(2) })));
    await insert(upsertProposal(db, draft({ type: "meta_description" })));
    expect(await all()).toHaveLength(3);
  });

  it("does not re-create a proposal the owner rejected", async () => {
    const id = await insert(upsertProposal(db, draft()));
    expect(await rejectItem(db, id)).toBe(true);
    expect(await upsertProposal(db, draft({ proposedValue: " New title" }))).toEqual({ skipped: "rejected_before" });
    // A different value is a new proposal.
    expect(await upsertProposal(db, draft({ proposedValue: "Another title" }))).toHaveProperty("id");
  });

  it("skips while an approved item for the same target and type is in flight", async () => {
    const id = await insert(upsertProposal(db, draft()));
    expect(await approveItem(db, id, "acct")).toBe(true);
    expect(await upsertProposal(db, draft({ proposedValue: "Other" }))).toEqual({ skipped: "in_flight" });
  });
});

describe("an undo sticks (I2)", () => {
  async function undone(): Promise<string> {
    const id = await insert(upsertProposal(db, draft()));
    await db.update(changeItems).set({ status: "rolled_back", appliedAt: new Date(), appliedValue: "New title", preChangeValue: "Old title" }).where(eq(changeItems.id, id));
    return id;
  }

  it("the value the owner undid is not proposed again; a different value is", async () => {
    await undone();
    expect(await upsertProposal(db, draft({ proposedValue: " New  title " }))).toEqual({ skipped: "undone_before" });
    expect(await all()).toHaveLength(1);
    expect(await upsertProposal(db, draft({ proposedValue: "A different title" }))).toHaveProperty("id");
  });

  it("only for the same target and type", async () => {
    await undone();
    expect(await upsertProposal(db, draft({ target: page(2) }))).toHaveProperty("id");
    expect(await upsertProposal(db, draft({ siteId: otherSiteId }))).toHaveProperty("id");
  });
});

describe("approval is bound to what the owner saw (C1)", () => {
  const seenOf = async (id: string) => (await item(id)).updatedAt.getTime();

  it("approves while the item is what the page showed", async () => {
    const id = await insert(upsertProposal(db, draft()));
    expect(await approveItem(db, id, "acct", undefined, await seenOf(id))).toBe(true);
    expect((await item(id)).status).toBe("approved");
  });

  it("a proposal superseded after the page was rendered approves nothing", async () => {
    const id = await insert(upsertProposal(db, draft()));
    const shown = await seenOf(id);
    await new Promise((r) => setTimeout(r, 5));
    await insert(upsertProposal(db, draft({ proposedValue: "Rewritten overnight" })));
    expect(await approveItem(db, id, "acct", undefined, shown)).toBe(false);
    expect(await approveItem(db, id, "acct", "My edit", shown)).toBe(false);
    expect(await item(id)).toMatchObject({ status: "pending", proposedValue: "Rewritten overnight", approvedBy: null });
  });

  it("a stamp stored with microseconds (database default) still matches its millisecond", async () => {
    const [row] = await db
      .insert(changeItems)
      .values({ siteId, type: "seo_title", target: page(7), targetKey: "post:7", currentValue: "Old", proposedValue: "New", reason: "r", mode: "wordpress" })
      .returning();
    expect(await approveItem(db, row.id, "acct", undefined, row.updatedAt.getTime())).toBe(true);
  });

  it("bulk: only the listed items, each only while unchanged", async () => {
    const a = await insert(upsertProposal(db, draft()));
    const b = await insert(upsertProposal(db, draft({ target: page(2) })));
    const shown = [{ id: a, at: await seenOf(a) }, { id: b, at: await seenOf(b) }, { id: a, at: await seenOf(a) }];
    await new Promise((r) => setTimeout(r, 5));
    await insert(upsertProposal(db, draft({ target: page(2), proposedValue: "Rewritten" })));
    const c = await insert(upsertProposal(db, draft({ target: page(3) })));
    const other = await insert(upsertProposal(db, draft({ siteId: otherSiteId })));
    const approved = await approvePendingOfType(db, siteId, "seo_title", "acct", [...shown, { id: other, at: await seenOf(other) }]);
    expect(approved.map((x) => x.id)).toEqual([a]);
    expect((await item(b)).status).toBe("pending");
    expect((await item(c)).status).toBe("pending");
    expect((await item(other)).status).toBe("pending");
    // The types approved one at a time stay out of bulk, list or no list.
    const robots = await insert(upsertProposal(db, draft({ type: "robots_txt", target: { url: "https://shop.example/", objectType: "site", objectId: null }, currentValue: null, proposedValue: "User-agent: *\nAllow: /" })));
    expect(await approvePendingOfType(db, siteId, "robots_txt", "acct", [{ id: robots, at: await seenOf(robots) }])).toEqual([]);
  });
});

describe("settled targets (I1)", () => {
  it("every status but failed and stale settles a target+type", async () => {
    const statuses = ["pending", "approved", "applied", "rejected", "rolled_back", "failed", "stale"] as const;
    for (const [i, status] of statuses.entries()) {
      const id = await insert(upsertProposal(db, draft({ target: page(i + 1) })));
      await db.update(changeItems).set({ status }).where(eq(changeItems.id, id));
    }
    const settled = await loadSettledTargets(db, siteId);
    expect(statuses.map((_, i) => settled.target("seo_title", page(i + 1)))).toEqual([true, true, true, true, true, false, false]);
    expect(settled.url("seo_title", "https://shop.example/p1")).toBe(true);
    expect(settled.url("meta_description", "https://shop.example/p1/")).toBe(false);
    expect((await loadSettledTargets(db, otherSiteId)).any("seo_title")).toBe(false);
  });

  it("images by src, links by destination, redirects by old path, sections by page", () => {
    const settled = settledTargets([
      { type: "image_alt", targetKey: "post:1|img:https://shop.example/a.jpg", target: { ...page(1), imageSrc: "https://shop.example/a.jpg" } },
      { type: "internal_link", targetKey: "post:1|anchor:beans>https://shop.example/p9/", target: { ...page(1), anchorText: "beans", linkTo: "https://shop.example/p9/" } },
      { type: "redirect", targetKey: "site:redirect|from:/old", target: { url: "https://shop.example/", objectType: "site", objectId: null, fromPath: "/old" } },
      { type: "content_edit", targetKey: "post:1|sec:About", target: { ...page(1), sectionHeading: "About" } },
    ]);
    expect(settled.url("image_alt", page(1).url, "https://shop.example/a.jpg")).toBe(true);
    expect(settled.url("image_alt", page(1).url, "https://shop.example/b.jpg")).toBe(false);
    expect(settled.url("internal_link", "https://shop.example/p9/", "https://shop.example/p9/")).toBe(true);
    expect(settled.url("internal_link", "https://shop.example/p8/", "https://shop.example/p8/")).toBe(false);
    expect(settled.url("redirect", "https://shop.example/old/", "/old/")).toBe(true);
    expect(settled.url("content_edit", page(1).url)).toBe(true);
    expect(settled.page("content_edit", { ...page(1), sectionHeading: "Another" })).toBe(true);
    expect(settled.target("content_edit", { ...page(1), sectionHeading: "Another" })).toBe(false);
    expect(settled.page("content_edit", page(2))).toBe(false);
  });
});

describe("approveItem / rejectItem", () => {
  it("approves a pending item once; a second approval is refused", async () => {
    const id = await insert(upsertProposal(db, draft()));
    expect(await approveItem(db, id, "acct")).toBe(true);
    const row = await item(id);
    expect(row).toMatchObject({ status: "approved", approvedBy: "acct" });
    expect(row.approvedAt).toBeInstanceOf(Date);
    expect(await approveItem(db, id, "acct")).toBe(false);
  });

  it("reject then approve is an illegal transition", async () => {
    const id = await insert(upsertProposal(db, draft()));
    expect(await rejectItem(db, id)).toBe(true);
    expect(await approveItem(db, id, "acct")).toBe(false);
    expect((await item(id)).status).toBe("rejected");
    expect(await rejectItem(db, id)).toBe(false);
  });

  it("an edited value passes the type's sanitizer before it is stored", async () => {
    const id = await insert(upsertProposal(db, draft()));
    expect(await approveItem(db, id, "acct", '<b onclick="x">Edited</b> title<script>alert(1)</script>')).toBe(true);
    expect((await item(id)).proposedValue).toBe("Edited title");
  });

  it("an edited value its sanitizer refuses approves nothing", async () => {
    const id = await insert(upsertProposal(db, draft()));
    expect(await approveItem(db, id, "acct", "x".repeat(400))).toBe(false);
    expect(await approveItem(db, id, "acct", "   ")).toBe(false);
    // An edit that is what's already live changes nothing.
    expect(await approveItem(db, id, "acct", " Old  title")).toBe(false);
    expect((await item(id)).status).toBe("pending");
  });

  it("an approved WordPress item can be cancelled before HUI picks it up, not after", async () => {
    const id = await insert(upsertProposal(db, draft()));
    await approveItem(db, id, "acct");
    expect(await rejectItem(db, id)).toBe(true);
    const id2 = await insert(upsertProposal(db, draft({ target: page(2) })));
    await approveItem(db, id2, "acct");
    await db.update(changeItems).set({ appliedAt: new Date() }).where(eq(changeItems.id, id2));
    expect(await rejectItem(db, id2)).toBe(false);
  });
});

describe("sanitizeEditedValue", () => {
  it.each<[ChangeType, string, string | null]>([
    ["seo_title", "  Hello <i>world</i> ", "Hello world"],
    ["meta_description", "x".repeat(1000), "x".repeat(1000)],
    ["meta_description", "x".repeat(1001), null],
    ["seo_title", "x".repeat(300), "x".repeat(300)],
    ["content_edit", '<p onclick="x">Hi<script>a</script></p><img src=x>', "<p>Hi</p>"],
    ["content_edit", "<script>a</script>", null],
    ["slug_change", "Best Burr Grinders!", "best-burr-grinders"],
    ["schema_jsonld", '{"@context":"https://schema.org","@type":"Recipe"}', null],
    ["noindex", " INDEX ", "index"],
    ["noindex", "maybe", null],
    ["canonical", "https://shop.example/a/", "https://shop.example/a/"],
    ["canonical", "javascript:alert(1)", null],
    ["post_terms", '["Coffee"," Grinders "]', '["Coffee","Grinders"]'],
    ["post_terms", '{"categories":["<b>x</b>"]}', '{"categories":["x"]}'],
    ["post_terms", "not json", null],
    ["internal_link", '<a href="/x">phrase</a>', null],
    ["robots_txt", "User-agent: *\n<html>\nDisallow: /a", "User-agent: *\nDisallow: /a"],
  ])("%s %j → %j", (type, input, out) => {
    expect(sanitizeEditedValue(type, input)).toBe(out);
  });
});

describe("checkEditedValue", () => {
  it("says whether an edit is too long or unsafe, using the connector's limits", () => {
    expect(checkEditedValue("seo_title", "x".repeat(301))).toEqual({ ok: false, reason: "too_long" });
    expect(checkEditedValue("seo_title", `<b>${"x".repeat(300)}</b>`)).toEqual({ ok: true, value: "x".repeat(300) });
    expect(checkEditedValue("image_alt", "a".repeat(301))).toEqual({ ok: false, reason: "too_long" });
    expect(checkEditedValue("excerpt", "a".repeat(1000))).toMatchObject({ ok: true });
    expect(checkEditedValue("seo_title", "<script>x</script>")).toEqual({ ok: false, reason: "invalid" });
    expect(checkEditedValue("robots_txt", `User-agent: *\n${"#".repeat(5001)}`)).toEqual({ ok: false, reason: "too_long" });
    expect(checkEditedValue("slug_change", "!!")).toEqual({ ok: false, reason: "invalid" });
  });
});

describe("bulkApprove", () => {
  it("approves only this site's pending items of that type", async () => {
    const a = await insert(upsertProposal(db, draft({ target: page(1) })));
    const b = await insert(upsertProposal(db, draft({ target: page(2) })));
    const rejected = await insert(upsertProposal(db, draft({ target: page(3) })));
    await rejectItem(db, rejected);
    const otherType = await insert(upsertProposal(db, draft({ type: "meta_description" })));
    const otherSite = await insert(upsertProposal(db, draft({ siteId: otherSiteId, target: { ...page(1), url: "https://other.example/p1/" } })));

    expect(await bulkApprove(db, siteId, "seo_title", "acct")).toBe(2);
    expect((await item(a)).status).toBe("approved");
    expect((await item(b)).status).toBe("approved");
    expect((await item(rejected)).status).toBe("rejected");
    expect((await item(otherType)).status).toBe("pending");
    expect((await item(otherSite)).status).toBe("pending");
    expect(await bulkApprove(db, siteId, "seo_title", "acct")).toBe(0);
  });

  it("never bulk-approves a type that is approved one at a time", async () => {
    const id = await insert(upsertProposal(db, draft({ type: "noindex", currentValue: "noindex", proposedValue: "index" })));
    expect(await bulkApprove(db, siteId, "noindex", "acct")).toBe(0);
    expect((await item(id)).status).toBe("pending");
  });
});

describe("markDone", () => {
  it("a manual item readable from the page waits for the next check (approved + markedDoneAt)", async () => {
    const id = await insert(upsertProposal(db, draft({ mode: "manual" })));
    expect(await markDone(db, id, "acct")).toBe(true);
    const row = await item(id);
    expect(row).toMatchObject({ status: "approved", approvedBy: "acct" });
    expect(row.markedDoneAt).toBeInstanceOf(Date);
    expect(row.appliedAt).toBeNull();
    expect(await markDone(db, id, "acct")).toBe(false);
  });

  it("a manual item HUI can't check on the page goes straight to applied", async () => {
    const id = await insert(upsertProposal(db, draft({ type: "excerpt", currentValue: null, proposedValue: "Short summary.", mode: "manual" })));
    await approveItem(db, id, "acct");
    expect(await markDone(db, id, "acct")).toBe(true);
    const row = await item(id);
    expect(row).toMatchObject({ status: "applied", appliedValue: "Short summary." });
    expect(row.appliedAt).toBeInstanceOf(Date);
  });

  it("refuses WordPress items and finished items", async () => {
    const wp = await insert(upsertProposal(db, draft()));
    expect(await markDone(db, wp, "acct")).toBe(false);
    const manual = await insert(upsertProposal(db, draft({ target: page(2), mode: "manual" })));
    await rejectItem(db, manual);
    expect(await markDone(db, manual, "acct")).toBe(false);
  });
});

describe("refreshItem", () => {
  it("re-reads the live value of a stale item and puts it back in the queue", async () => {
    const id = await insert(upsertProposal(db, draft()));
    await db.update(changeItems).set({ status: "stale" }).where(eq(changeItems.id, id));
    expect(await refreshItem(db, id, readingConnector("Owner's title"))).toBe("pending");
    expect(await item(id)).toMatchObject({ status: "pending", currentValue: "Owner's title", error: null });
  });

  it("clears a failed item's error and approval", async () => {
    const id = await insert(upsertProposal(db, draft()));
    await approveItem(db, id, "acct");
    await db.update(changeItems).set({ status: "failed", error: "boom" }).where(eq(changeItems.id, id));
    expect(await refreshItem(db, id, readingConnector("Old title"))).toBe("pending");
    expect(await item(id)).toMatchObject({ status: "pending", error: null, approvedBy: null, approvedAt: null });
  });

  it("a failed item whose write did land becomes applied, keeping the value from before (Undo works)", async () => {
    const id = await insert(upsertProposal(db, draft()));
    await approveItem(db, id, "acct");
    await db
      .update(changeItems)
      .set({ status: "failed", error: "gave up", preChangeValue: "Old title" })
      .where(eq(changeItems.id, id));
    expect(await refreshItem(db, id, readingConnector("New title"))).toBe("applied");
    const row = await item(id);
    expect(row).toMatchObject({ status: "applied", preChangeValue: "Old title", appliedValue: "New title", error: null });
    expect(row.appliedAt).toBeInstanceOf(Date);
    expect(await requestUndo(db, id)).toBe(true);
  });

  it("keeps the item as it was when the live value can't be read", async () => {
    const id = await insert(upsertProposal(db, draft()));
    await db.update(changeItems).set({ status: "stale" }).where(eq(changeItems.id, id));
    expect(await refreshItem(db, id, readingConnector({ fail: "This section isn't on the page any more." }))).toBe(false);
    expect(await item(id)).toMatchObject({ status: "stale", error: "This section isn't on the page any more." });
  });

  it("is illegal from pending, and when a newer pending proposal exists", async () => {
    const id = await insert(upsertProposal(db, draft()));
    expect(await refreshItem(db, id, readingConnector("x"))).toBe(false);
    await db.update(changeItems).set({ status: "stale" }).where(eq(changeItems.id, id));
    await insert(upsertProposal(db, draft({ proposedValue: "Newer" })));
    expect(await refreshItem(db, id, readingConnector("x"))).toBe(false);
    expect((await item(id)).status).toBe("stale");
  });
});

describe("requestUndo", () => {
  it("is allowed for an applied WordPress item and bumps updatedAt", async () => {
    const id = await insert(upsertProposal(db, draft()));
    const past = new Date("2026-01-01T00:00:00Z");
    await db
      .update(changeItems)
      .set({ status: "applied", appliedAt: past, updatedAt: past, error: "Changed since HUI applied it; not undone." })
      .where(eq(changeItems.id, id));
    expect(await requestUndo(db, id)).toBe(true);
    const row = await item(id);
    expect(row.updatedAt.getTime()).toBeGreaterThan(past.getTime());
    expect(row.error).toBeNull();
  });

  it("is illegal for pending, manual or rolled-back items", async () => {
    const id = await insert(upsertProposal(db, draft()));
    expect(await requestUndo(db, id)).toBe(false);
    const manual = await insert(upsertProposal(db, draft({ target: page(2), mode: "manual" })));
    await db.update(changeItems).set({ status: "applied", appliedAt: new Date() }).where(eq(changeItems.id, manual));
    expect(await requestUndo(db, manual)).toBe(false);
    await db.update(changeItems).set({ status: "rolled_back", appliedAt: new Date() }).where(eq(changeItems.id, id));
    expect(await requestUndo(db, id)).toBe(false);
  });
});
