import { and, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import { siteWritingProfiles as t } from "@/lib/db/schema";
import { STORY_CAP, VOICE_CAP } from "./types";

export interface WritingProfile {
  voice: string;
  story: string;
  voiceBuiltAt: Date | null;
  ownerEditedAt: Date | null;
  fullSince: Date | null;
  updatedAt: Date;
}

type AppendResult = "added" | "skipped_full" | "none";

/** A file counts as having room again when it is under this share of its cap. */
const ROOM = 0.9;

/**
 * Every write sets updated_at to a millisecond-precision value that is strictly
 * greater than the previous one, so JS Dates round-trip exactly and a stale owner
 * save is always detected.
 */
const nextUpdatedAt = sql`greatest(date_trunc('milliseconds', clock_timestamp()), ${t.updatedAt} + interval '1 millisecond')`;

function toProfile(row: typeof t.$inferSelect): WritingProfile {
  const { voice, story, voiceBuiltAt, ownerEditedAt, fullSince, updatedAt } = row;
  return { voice, story, voiceBuiltAt, ownerEditedAt, fullSince, updatedAt };
}

export async function getProfile(db: Db, siteId: string): Promise<WritingProfile> {
  await db.insert(t).values({ siteId, updatedAt: new Date() }).onConflictDoNothing();
  const [row] = await db.select().from(t).where(eq(t.siteId, siteId));
  return toProfile(row);
}

/** `label` completes "added from <label>: <title>, <date>". */
function block(text: string, marker: { topicTitle: string; date: string }, label: "interview" | "site" = "interview"): string {
  const title = marker.topicTitle.replace(/[\r\n]+/g, " ").replace(/-->/g, "").replace(/--/g, "-").trim();
  return `\n\n<!-- added from ${label}: ${title}, ${marker.date} -->\n${text.trim()}`;
}

async function appendOne(db: Db, siteId: string, field: "voice" | "story", addition: string): Promise<AppendResult> {
  const col = t[field];
  const cap = field === "voice" ? VOICE_CAP : STORY_CAP;
  const updated = await db
    .update(t)
    .set({ [field]: sql`${col} || ${addition}`, updatedAt: nextUpdatedAt })
    .where(and(eq(t.siteId, siteId), sql`char_length(${col}) + ${addition.length} <= ${cap}`))
    .returning({ siteId: t.siteId });
  if (updated.length > 0) return "added";
  await db
    .update(t)
    .set({ fullSince: sql`now()`, updatedAt: nextUpdatedAt })
    .where(and(eq(t.siteId, siteId), isNull(t.fullSince)));
  return "skipped_full";
}

/** AI additions only append, in SQL, so concurrent appends and owner text are never overwritten. */
export async function appendToProfile(
  db: Db,
  siteId: string,
  add: { voice?: string; story?: string },
  marker: { topicTitle: string; date: string },
): Promise<{ voice: AppendResult; story: AppendResult }> {
  await getProfile(db, siteId);
  const out: { voice: AppendResult; story: AppendResult } = { voice: "none", story: "none" };
  for (const field of ["voice", "story"] as const) {
    const text = add[field]?.trim();
    if (!text) continue;
    out[field] = await appendOne(db, siteId, field, block(text, marker));
  }
  return out;
}

export async function saveOwnerProfile(
  db: Db,
  siteId: string,
  input: { voice: string; story: string; expectedUpdatedAt: Date },
): Promise<{ ok: true; updatedAt: Date } | { ok: false; reason: "stale"; current: WritingProfile } | { ok: false; reason: "too_long" }> {
  if (input.voice.length > VOICE_CAP || input.story.length > STORY_CAP) return { ok: false, reason: "too_long" };
  const roomy = input.voice.length <= VOICE_CAP * ROOM && input.story.length <= STORY_CAP * ROOM;
  const updated = await db
    .update(t)
    .set({
      voice: input.voice,
      story: input.story,
      ownerEditedAt: sql`now()`,
      updatedAt: nextUpdatedAt,
      ...(roomy ? { fullSince: null } : {}),
    })
    .where(and(eq(t.siteId, siteId), sql`date_trunc('milliseconds', ${t.updatedAt}) = ${input.expectedUpdatedAt.toISOString()}::timestamptz`))
    .returning({ updatedAt: t.updatedAt });
  if (updated.length > 0) return { ok: true, updatedAt: updated[0].updatedAt };
  return { ok: false, reason: "stale", current: await getProfile(db, siteId) };
}

/**
 * Bootstrap result: voice only into an untouched empty voice; story facts are appended only the
 * first time (voiceBuiltAt null). One transaction, so a failure cannot leave facts appended
 * without voiceBuiltAt set (a retry would append them twice). `replaceVoice` (a rebuild) swaps a
 * non-empty voice too, but still never touches a voice the owner has edited.
 */
export async function setVoiceBuilt(
  db: Db,
  siteId: string,
  voice: string | null,
  storyFacts: string | null,
  at: Date,
  opts: { replaceVoice?: boolean } = {},
): Promise<void> {
  await getProfile(db, siteId);
  await db.transaction(async (tx) => {
    const [row] = await tx.select({ builtAt: t.voiceBuiltAt }).from(t).where(eq(t.siteId, siteId)).for("update");
    const text = voice?.trim();
    if (text && text.length <= VOICE_CAP) {
      await tx
        .update(t)
        .set({ voice: text, updatedAt: nextUpdatedAt })
        .where(and(eq(t.siteId, siteId), isNull(t.ownerEditedAt), ...(opts.replaceVoice ? [] : [eq(t.voice, "")])));
    }
    const facts = storyFacts?.trim();
    if (facts && row?.builtAt === null) {
      await appendOne(tx, siteId, "story", block(facts, { topicTitle: "your site", date: at.toISOString().slice(0, 10) }, "site"));
    }
    await tx.update(t).set({ voiceBuiltAt: at }).where(eq(t.siteId, siteId));
  });
}
