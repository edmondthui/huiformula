import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/lib/db/client";
import { siteWritingProfiles, sites, user } from "@/lib/db/schema";
import { STORY_CAP, VOICE_CAP } from "@/lib/articles/types";
import { appendToProfile, getProfile, saveOwnerProfile, setVoiceBuilt } from "@/lib/articles/profile";
import { createTestDb } from "../../helpers/db";

let db: Db;
let siteId: string;
const marker = { topicTitle: "Cold brew", date: "2026-12-15" };

async function setRow(values: Partial<typeof siteWritingProfiles.$inferInsert>) {
  await getProfile(db, siteId);
  await db.update(siteWritingProfiles).set(values).where(eq(siteWritingProfiles.siteId, siteId));
}

beforeEach(async () => {
  db = await createTestDb();
  await db.insert(user).values({ id: "acct", name: "Owner", email: "owner@shop.example", emailVerified: true });
  const [s] = await db.insert(sites).values({ accountId: "acct", url: "https://shop.example/", domain: "shop.example" }).returning();
  siteId = s.id;
});

describe("getProfile", () => {
  it("creates an empty row on first read and is stable after", async () => {
    const a = await getProfile(db, siteId);
    expect(a).toMatchObject({ voice: "", story: "", voiceBuiltAt: null, ownerEditedAt: null, fullSince: null });
    const b = await getProfile(db, siteId);
    expect(b.updatedAt.getTime()).toBe(a.updatedAt.getTime());
  });
});

describe("appendToProfile", () => {
  it("appends under a dated marker and never rewrites", async () => {
    await setRow({ story: "A" });
    const r = await appendToProfile(db, siteId, { story: "B" }, marker);
    expect(r).toEqual({ voice: "none", story: "added" });
    expect((await getProfile(db, siteId)).story).toBe("A\n\n<!-- added from interview: Cold brew, 2026-12-15 -->\nB");
  });

  it("skips an addition that would pass the cap and marks the file full", async () => {
    await setRow({ story: "x".repeat(29_990) });
    const r = await appendToProfile(db, siteId, { story: "y".repeat(20) }, marker);
    expect(r.story).toBe("skipped_full");
    const p = await getProfile(db, siteId);
    expect(p.story).toBe("x".repeat(29_990));
    expect(p.fullSince).toBeInstanceOf(Date);
  });

  it("appends voice and story independently and respects the voice cap", async () => {
    await setRow({ voice: "v".repeat(VOICE_CAP - 5) });
    const r = await appendToProfile(db, siteId, { voice: "too long to fit", story: "fact" }, marker);
    expect(r).toEqual({ voice: "skipped_full", story: "added" });
    expect((await getProfile(db, siteId)).story).toContain("fact");
  });

  it("concurrent appends both land", async () => {
    await getProfile(db, siteId);
    await Promise.all([
      appendToProfile(db, siteId, { story: "ONE" }, marker),
      appendToProfile(db, siteId, { story: "TWO" }, marker),
    ]);
    const { story } = await getProfile(db, siteId);
    expect(story).toContain("ONE");
    expect(story).toContain("TWO");
  });

  it("a marker title cannot close the comment early", async () => {
    await appendToProfile(db, siteId, { story: "B" }, { topicTitle: "a --> <b>\nc", date: "2026-12-15" });
    const { story } = await getProfile(db, siteId);
    expect(story.match(/-->/g)).toHaveLength(1);
  });

  it("does nothing for empty additions", async () => {
    const before = await getProfile(db, siteId);
    expect(await appendToProfile(db, siteId, { story: "  " }, marker)).toEqual({ voice: "none", story: "none" });
    expect((await getProfile(db, siteId)).updatedAt.getTime()).toBe(before.updatedAt.getTime());
  });
});

describe("saveOwnerProfile", () => {
  it("saves after a fresh read and sets ownerEditedAt", async () => {
    const p = await getProfile(db, siteId);
    const r = await saveOwnerProfile(db, siteId, { voice: "warm", story: "we roast", expectedUpdatedAt: p.updatedAt });
    expect(r).toMatchObject({ ok: true });
    const after = await getProfile(db, siteId);
    expect(after).toMatchObject({ voice: "warm", story: "we roast" });
    expect(after.ownerEditedAt).toBeInstanceOf(Date);
    // a second save with the new version also works
    expect(await saveOwnerProfile(db, siteId, { voice: "warmer", story: "we roast", expectedUpdatedAt: after.updatedAt })).toMatchObject({ ok: true });
  });

  it("stale owner save is refused, not merged", async () => {
    const old = await getProfile(db, siteId);
    await appendToProfile(db, siteId, { story: "AI fact" }, marker);
    const r = await saveOwnerProfile(db, siteId, { voice: "mine", story: "mine", expectedUpdatedAt: old.updatedAt });
    expect(r.ok).toBe(false);
    if (!r.ok && r.reason === "stale") {
      expect(r.current.story).toContain("AI fact");
    } else throw new Error("expected stale");
    expect((await getProfile(db, siteId)).voice).toBe("");
  });

  it("refuses over-cap text", async () => {
    const p = await getProfile(db, siteId);
    expect(await saveOwnerProfile(db, siteId, { voice: "v".repeat(VOICE_CAP + 1), story: "", expectedUpdatedAt: p.updatedAt })).toEqual({ ok: false, reason: "too_long" });
    expect(await saveOwnerProfile(db, siteId, { voice: "", story: "s".repeat(STORY_CAP + 1), expectedUpdatedAt: p.updatedAt })).toEqual({ ok: false, reason: "too_long" });
  });

  it("clears fullSince when both files fit with room, keeps it otherwise", async () => {
    await setRow({ story: "x".repeat(29_990) });
    await appendToProfile(db, siteId, { story: "y".repeat(20) }, marker);
    let p = await getProfile(db, siteId);
    expect(p.fullSince).not.toBeNull();
    await saveOwnerProfile(db, siteId, { voice: "", story: "s".repeat(STORY_CAP), expectedUpdatedAt: p.updatedAt });
    p = await getProfile(db, siteId);
    expect(p.fullSince).not.toBeNull();
    await saveOwnerProfile(db, siteId, { voice: "", story: "short", expectedUpdatedAt: p.updatedAt });
    expect((await getProfile(db, siteId)).fullSince).toBeNull();
  });
});

describe("setVoiceBuilt", () => {
  const at = new Date("2026-12-15T10:00:00Z");

  it("writes an empty voice, appends story facts, sets voiceBuiltAt", async () => {
    await setVoiceBuilt(db, siteId, "plain and warm", "Founded 2019", at);
    const p = await getProfile(db, siteId);
    expect(p.voice).toBe("plain and warm");
    expect(p.story).toContain("Founded 2019");
    expect(p.voiceBuiltAt?.getTime()).toBe(at.getTime());
  });

  it("never overwrites an owner-edited voice", async () => {
    const p = await getProfile(db, siteId);
    await saveOwnerProfile(db, siteId, { voice: "", story: "", expectedUpdatedAt: p.updatedAt });
    await setVoiceBuilt(db, siteId, "AI voice", null, at);
    const after = await getProfile(db, siteId);
    expect(after.voice).toBe("");
    expect(after.voiceBuiltAt?.getTime()).toBe(at.getTime());
  });

  it("never overwrites an existing voice", async () => {
    await setRow({ voice: "existing" });
    await setVoiceBuilt(db, siteId, "AI voice", null, at);
    expect((await getProfile(db, siteId)).voice).toBe("existing");
  });

  it("a rebuild replaces an AI voice, never re-adds story facts, and never touches an owner-edited voice", async () => {
    await setVoiceBuilt(db, siteId, "first voice", "Founded 2019", at);
    await setVoiceBuilt(db, siteId, "second voice", "Founded 2019", new Date("2026-12-16T10:00:00Z"), { replaceVoice: true });
    const p = await getProfile(db, siteId);
    expect(p.voice).toBe("second voice");
    expect(p.story.match(/Founded 2019/g)).toHaveLength(1);
    await saveOwnerProfile(db, siteId, { voice: "mine", story: p.story, expectedUpdatedAt: p.updatedAt });
    await setVoiceBuilt(db, siteId, "third voice", null, at, { replaceVoice: true });
    expect((await getProfile(db, siteId)).voice).toBe("mine");
  });

  it("marks bootstrap facts as added from the site", async () => {
    await setVoiceBuilt(db, siteId, null, "Founded 2019", at);
    expect((await getProfile(db, siteId)).story).toBe("\n\n<!-- added from site: your site, 2026-12-15 -->\nFounded 2019");
  });

  it("a second call does not append the facts again", async () => {
    await setVoiceBuilt(db, siteId, "plain", "Founded 2019", at);
    await setVoiceBuilt(db, siteId, "plain", "Founded 2019", new Date("2026-12-16T10:00:00Z"));
    const p = await getProfile(db, siteId);
    expect(p.story.match(/Founded 2019/g)).toHaveLength(1);
    expect(p.voiceBuiltAt?.getTime()).toBe(new Date("2026-12-16T10:00:00Z").getTime());
  });

  it("sets voiceBuiltAt even with nothing to write", async () => {
    await setVoiceBuilt(db, siteId, null, null, at);
    expect((await getProfile(db, siteId)).voiceBuiltAt?.getTime()).toBe(at.getTime());
  });
});
