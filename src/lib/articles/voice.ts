/**
 * Learns a site's writing voice from its own crawled pages, once per site, on the owner's key.
 * Never logs prompts, page text or the resulting files.
 */
import type { generateText, LanguageModel } from "ai";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { TokenBudget } from "@/lib/ai/budget";
import { monthlyTokensCommitted } from "@/lib/ai/credentials";
import { dbStepRecorder, fixedErrorRecorder, runAiStep } from "@/lib/ai/run-ai-step";
import { sanitizePlainText } from "@/lib/connectors/sanitize";
import type { Db } from "@/lib/db/client";
import { aiCredentials, pageSnapshots, runs } from "@/lib/db/schema";
import { setVoiceBuilt } from "./profile";
import { voicePrompt, VOICE_SYSTEM } from "./prompts";
import { STORY_CAP, VOICE_CAP, VOICE_TOKEN_BUDGET } from "./types";

export const VOICE_OUTPUT_TOKENS = 3_000;
export const VOICE_SAMPLE_PAGES = 12;
export const VOICE_SAMPLE_CHARS = 24_000;
/** Fewer words than this across the samples: not enough to learn a voice from. */
export const VOICE_MIN_WORDS = 800;

export type VoiceOutcome = "built" | "too_little_text" | "no_key" | "over_cap" | "budget_hit" | "failed";

export const voiceSchema = z.object({ voice: z.string(), storyFacts: z.string() });

/** A URL path with one of these segments (or a /yyyy/ dated archive) counts as a blog post or article. */
const BLOG_LIKE = "/(blog|news|articles|posts)/|/(19|20)[0-9][0-9]/";
/** The URL's path only: no origin, query or fragment. */
const PATH_RE = "^https?://[^/?#]+([^?#]*)";

/**
 * Up to 12 live pages from the latest succeeded audit or daily run that stored snapshots: blog-like
 * URLs first, then the longer pages. Their `textSample`s add up to at most 24,000 characters
 * (the last one is cut to fit).
 */
export async function voiceSamples(db: Db, siteId: string): Promise<{ url: string; text: string }[]> {
  const [run] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        eq(runs.siteId, siteId),
        eq(runs.status, "succeeded"),
        inArray(runs.type, ["audit", "daily"]),
        sql`exists (select 1 from ${pageSnapshots} where ${pageSnapshots.runId} = ${runs.id})`,
      ),
    )
    .orderBy(sql`coalesce(${runs.finishedAt}, ${runs.startedAt}) desc nulls last`)
    .limit(1);
  if (!run) return [];
  const url = sql<string>`${pageSnapshots.data}->>'url'`;
  const rows = await db
    .select({ url, text: sql<string>`${pageSnapshots.data}->>'textSample'` })
    .from(pageSnapshots)
    .where(
      and(
        eq(pageSnapshots.runId, run.id),
        sql`(${pageSnapshots.data}->>'status')::int between 200 and 299`,
        sql`coalesce(${pageSnapshots.data}->>'textSample', '') <> ''`,
      ),
    )
    .orderBy(
      sql`(coalesce(substring(${url} from ${PATH_RE}), '') ~* ${BLOG_LIKE}) desc`,
      sql`coalesce((${pageSnapshots.data}->>'wordCount')::int, 0) desc`,
      url,
    )
    .limit(VOICE_SAMPLE_PAGES);
  const out: { url: string; text: string }[] = [];
  let total = 0;
  for (const r of rows) {
    const room = VOICE_SAMPLE_CHARS - total;
    if (room <= 0) break;
    const text = r.text.length > room ? r.text.slice(0, room) : r.text;
    total += text.length;
    out.push({ url: r.url, text });
  }
  return out;
}

const wordsIn = (s: string) => (s.trim() === "" ? 0 : s.trim().split(/\s+/).length);

/** AI text, line by line: tags and angle brackets stripped, newlines kept, runs of blank lines collapsed, cut to `cap`. */
export function cleanDocument(raw: string, cap: number): string {
  const lines = raw.split(/\r?\n/).map((l) => sanitizePlainText(l, Number.MAX_SAFE_INTEGER) ?? "");
  const joined = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return joined.length > cap ? joined.slice(0, cap).trim() : joined;
}

export interface BuildVoiceOptions {
  siteId: string;
  accountId: string;
  /** The voice run: its step and token use are recorded on it. */
  runId: string;
  budget: TokenBudget;
  /** The owner's writer model; null when no key could be loaded (no AI call, `no_key`). */
  model: LanguageModel | null;
  /** A rebuild: replaces an existing voice (never an owner-edited one) instead of filling an empty one. */
  replaceVoice?: boolean;
  /** Injectable for tests. */
  generate?: typeof generateText;
  now?: () => Date;
}

export async function buildVoice(db: Db, opts: BuildVoiceOptions): Promise<VoiceOutcome> {
  const now = opts.now ?? (() => new Date());
  if (!opts.model) return "no_key";
  const [cred] = await db.select({ cap: aiCredentials.monthlyTokenCap }).from(aiCredentials).where(eq(aiCredentials.accountId, opts.accountId));
  if (!cred) return "no_key";
  if (cred.cap !== null && (await monthlyTokensCommitted(db, opts.accountId, now(), { excludeRunId: opts.runId })) + VOICE_TOKEN_BUDGET > cred.cap) {
    return "over_cap";
  }

  const samples = await voiceSamples(db, opts.siteId);
  if (samples.reduce((n, s) => n + wordsIn(s.text), 0) < VOICE_MIN_WORDS) {
    // Marked built so it never re-runs by itself; the voice stays empty.
    await setVoiceBuilt(db, opts.siteId, null, null, now());
    return "too_little_text";
  }

  const res = await runAiStep({
    name: "voice_bootstrap",
    runId: opts.runId,
    budget: opts.budget,
    model: opts.model,
    schema: voiceSchema,
    system: VOICE_SYSTEM,
    prompt: voicePrompt(samples),
    maxOutputTokens: VOICE_OUTPUT_TOKENS,
    // Provider error text can echo the prompt (site text) or key material: the step stores a fixed label only.
    recorder: fixedErrorRecorder(dbStepRecorder(db)),
    ...(opts.generate ? { generate: opts.generate } : {}),
  });
  if (res.status === "skipped_budget") return "budget_hit";
  if (res.status !== "ok") return "failed";
  const parsed = voiceSchema.safeParse(res.value);
  if (!parsed.success) return "failed";

  const voice = cleanDocument(parsed.data.voice, VOICE_CAP);
  const facts = cleanDocument(parsed.data.storyFacts, STORY_CAP);
  if (voice === "") return "failed";
  await setVoiceBuilt(db, opts.siteId, voice, facts === "" ? null : facts, now(), { replaceVoice: opts.replaceVoice });
  return "built";
}
