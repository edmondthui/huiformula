import type { generateText, LanguageModel } from "ai";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TokenBudget } from "@/lib/ai/budget";
import { getProfile } from "@/lib/articles/profile";
import { VOICE_SYSTEM } from "@/lib/articles/prompts";
import { VOICE_TOKEN_BUDGET } from "@/lib/articles/types";
import { buildVoice, voiceSamples } from "@/lib/articles/voice";
import type { PageSnapshot } from "@/lib/crawl/types";
import type { Db } from "@/lib/db/client";
import { aiCredentials, pageSnapshots, runs, sites, user } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";

const ORIGIN = "https://brew.example";
const MODEL = { id: "m" } as unknown as LanguageModel;
type Generate = typeof generateText;
type Call = { system: string; prompt: string; maxOutputTokens: number };

let db: Db;
let siteId: string;
let runId: string;

const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(" ");

function snap(path: string, wordCount: number, over: Partial<PageSnapshot> = {}): PageSnapshot {
  return {
    url: `${ORIGIN}${path}`, status: 200, redirectChain: [], contentType: "text/html", title: null, metaDescription: null,
    canonical: null, robotsMeta: null, xRobotsTag: null, h1: [], h2: [], h3: [], wordCount, textSample: words(wordCount), internalLinks: [],
    externalLinks: [], images: [], jsonLd: [], hreflang: [], lang: "en", contentHash: path, isHttps: true, mixedContent: [], truncated: false, ...over,
  };
}

async function crawlRun(pages: PageSnapshot[], type: "audit" | "daily" = "audit", status: "succeeded" | "failed" = "succeeded", finishedAt = new Date()) {
  const [r] = await db.insert(runs).values({ siteId, type, mode: "free", status, tokenBudget: 0, startedAt: finishedAt, finishedAt }).returning();
  if (pages.length) await db.insert(pageSnapshots).values(pages.map((p) => ({ runId: r.id, url: p.url, data: p })));
  return r.id;
}

function fakeGenerate(output: { voice: string; storyFacts: string }) {
  const calls: Call[] = [];
  const generate = vi.fn(async (opts: Call) => {
    calls.push(opts);
    return { output, usage: { inputTokens: 500, outputTokens: 500 } };
  }) as unknown as Generate;
  return { generate, calls };
}

const build = (generate: Generate, over: Partial<Parameters<typeof buildVoice>[1]> = {}) =>
  buildVoice(db, { siteId, accountId: "acct", runId, budget: new TokenBudget(VOICE_TOKEN_BUDGET), model: MODEL, generate, now: () => new Date("2026-12-15T10:00:00Z"), ...over });

beforeEach(async () => {
  db = await createTestDb();
  await db.insert(user).values({ id: "acct", name: "Owner", email: "owner@brew.example", emailVerified: true });
  const [s] = await db.insert(sites).values({ accountId: "acct", url: `${ORIGIN}/`, domain: "brew.example" }).returning();
  siteId = s.id;
  const [r] = await db
    .insert(runs)
    .values({ siteId, type: "voice", mode: "paid", status: "running", tokenBudget: VOICE_TOKEN_BUDGET, startedAt: new Date() })
    .returning();
  runId = r.id;
  await db.insert(aiCredentials).values({ accountId: "acct", provider: "anthropic", model: "m", keyEnc: "x", keyLast4: "abcd", validatedAt: new Date() });
});

describe("voiceSamples", () => {
  it("orders blog-like and long pages first and caps total text at 24_000 chars", async () => {
    await crawlRun([
      snap("/about", 900),
      snap("/blog/short-post", 300),
      snap("/blog/long-post", 1_400),
      snap("/shop", 1_500),
      snap("/gone", 800, { status: 404 }),
    ]);
    const out = await voiceSamples(db, siteId);
    expect(out.map((s) => s.url.replace(ORIGIN, ""))).toEqual(["/blog/long-post", "/blog/short-post", "/shop", "/about"]);

    const big = "x".repeat(10_000);
    await db.delete(pageSnapshots);
    await crawlRun(["/blog/a", "/blog/b", "/blog/c", "/blog/d"].map((p, i) => snap(p, 1_400 - i, { textSample: big })));
    const capped = await voiceSamples(db, siteId);
    expect(capped).toHaveLength(3);
    expect(capped.reduce((n, s) => n + s.text.length, 0)).toBe(24_000);
    expect(capped[2].text).toHaveLength(4_000);
  });

  it("blog priority follows the spec's set, on the path only", async () => {
    await crawlRun([
      snap("/resources", 1_500),
      snap("/learn", 1_400),
      snap("/blog", 1_300),
      snap("/shop?ref=/blog/x", 1_200),
      snap("/2024/05/post", 100),
      snap("/news/update", 90),
    ]);
    const out = await voiceSamples(db, siteId);
    expect(out.map((s) => s.url.replace(ORIGIN, ""))).toEqual(["/2024/05/post", "/news/update", "/resources", "/learn", "/blog", "/shop?ref=/blog/x"]);
  });

  it("takes at most 12 pages, from the latest succeeded run that has snapshots", async () => {
    await crawlRun([snap("/old", 500)], "audit", "succeeded", new Date("2026-12-01T00:00:00Z"));
    await crawlRun([snap("/failed", 500)], "daily", "failed", new Date("2026-12-14T00:00:00Z"));
    await crawlRun(Array.from({ length: 15 }, (_, i) => snap(`/p${i}`, 100 + i)), "daily", "succeeded", new Date("2026-12-10T00:00:00Z"));
    const out = await voiceSamples(db, siteId);
    expect(out).toHaveLength(12);
    expect(out.every((s) => s.url.includes("/p"))).toBe(true);
  });

  it("is empty with no crawl", async () => {
    expect(await voiceSamples(db, siteId)).toEqual([]);
  });
});

describe("buildVoice", () => {
  it("too little text makes no call and still sets voiceBuiltAt", async () => {
    await crawlRun([snap("/", 300), snap("/about", 200)]);
    const { generate } = fakeGenerate({ voice: "x", storyFacts: "y" });
    expect(await build(generate)).toBe("too_little_text");
    expect(generate).not.toHaveBeenCalled();
    const p = await getProfile(db, siteId);
    expect(p.voice).toBe("");
    expect(p.voiceBuiltAt?.toISOString()).toBe("2026-12-15T10:00:00.000Z");
  });

  it("writes the voice and appends story facts", async () => {
    await crawlRun([snap("/blog/a", 900)]);
    const { generate, calls } = fakeGenerate({ voice: "## Tone\n- warm <b>and</b> plain\n\n\n\n- short", storyFacts: "- Founded in 2019" });
    expect(await build(generate)).toBe("built");
    expect(calls).toHaveLength(1);
    expect(calls[0].system).toBe(VOICE_SYSTEM);
    expect(calls[0].maxOutputTokens).toBe(3_000);
    expect(calls[0].prompt).toContain(`<page url="${ORIGIN}/blog/a">`);
    const p = await getProfile(db, siteId);
    expect(p.voice).toBe("## Tone\n- warm and plain\n\n- short");
    expect(p.story).toContain("<!-- added from site: your site, 2026-12-15 -->");
    expect(p.story).toContain("- Founded in 2019");
    expect(p.voiceBuiltAt).toBeInstanceOf(Date);
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run.tokensUsed).toBeGreaterThan(0);
  });

  it("a rebuild (replaceVoice) replaces the voice of a built site and adds no story facts again", async () => {
    await crawlRun([snap("/blog/a", 900)]);
    expect(await build(fakeGenerate({ voice: "old voice", storyFacts: "- Founded in 2019" }).generate)).toBe("built");
    const kept = await build(fakeGenerate({ voice: "new voice", storyFacts: "- Founded in 2019" }).generate);
    expect(kept).toBe("built");
    expect((await getProfile(db, siteId)).voice).toBe("old voice");
    expect(await build(fakeGenerate({ voice: "new voice", storyFacts: "- Founded in 2019" }).generate, { replaceVoice: true })).toBe("built");
    const p = await getProfile(db, siteId);
    expect(p.voice).toBe("new voice");
    expect(p.story.match(/Founded in 2019/g)).toHaveLength(1);
  });

  it("truncates the voice to its cap", async () => {
    await crawlRun([snap("/blog/a", 900)]);
    const { generate } = fakeGenerate({ voice: Array.from({ length: 800 }, (_, i) => `- line ${i} here`).join("\n"), storyFacts: "" });
    expect(await build(generate)).toBe("built");
    const p = await getProfile(db, siteId);
    expect(p.voice.length).toBeLessThanOrEqual(6_000);
    expect(p.story).toBe("");
  });

  it("over_cap makes no call", async () => {
    await crawlRun([snap("/blog/a", 900)]);
    await db.update(aiCredentials).set({ monthlyTokenCap: VOICE_TOKEN_BUDGET - 1 });
    const { generate } = fakeGenerate({ voice: "x", storyFacts: "" });
    expect(await build(generate)).toBe("over_cap");
    expect(generate).not.toHaveBeenCalled();
    expect((await getProfile(db, siteId)).voiceBuiltAt).toBeNull();
  });

  it("no_key without a model or a stored key, with no call", async () => {
    await crawlRun([snap("/blog/a", 900)]);
    const { generate } = fakeGenerate({ voice: "x", storyFacts: "" });
    expect(await build(generate, { model: null })).toBe("no_key");
    await db.delete(aiCredentials);
    expect(await build(generate)).toBe("no_key");
    expect(generate).not.toHaveBeenCalled();
  });

  it("budget_hit when the budget cannot cover the call, voiceBuiltAt stays null", async () => {
    await crawlRun([snap("/blog/a", 900)]);
    const { generate } = fakeGenerate({ voice: "x", storyFacts: "" });
    expect(await build(generate, { budget: new TokenBudget(10) })).toBe("budget_hit");
    expect(generate).not.toHaveBeenCalled();
    expect((await getProfile(db, siteId)).voiceBuiltAt).toBeNull();
  });

  it("failed when the model throws", async () => {
    await crawlRun([snap("/blog/a", 900)]);
    const generate = vi.fn(async () => {
      throw new Error("boom");
    }) as unknown as Generate;
    expect(await build(generate)).toBe("failed");
    expect((await getProfile(db, siteId)).voiceBuiltAt).toBeNull();
  });
});
