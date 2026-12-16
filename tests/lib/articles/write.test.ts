import type { generateText, LanguageModel } from "ai";
import { asc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TokenBudget } from "@/lib/ai/budget";
import { HUMANIZE_SYSTEM } from "@/lib/articles/humanize";
import { getProfile } from "@/lib/articles/profile";
import { BRIEF_SYSTEM, DRAFT_SYSTEM, PROFILE_UPDATE_SYSTEM, REVIEW_SYSTEM, SEO_SYSTEM, VOICE_SYSTEM } from "@/lib/articles/prompts";
import { ARTICLE_TOKEN_BUDGET } from "@/lib/articles/types";
import { briefSchema, writeArticle, WRITE_STEP_LABELS, type WriteOutcome } from "@/lib/articles/write";
import type { PageSnapshot } from "@/lib/crawl/types";
import type { Db } from "@/lib/db/client";
import { aiCredentials, articles, articleTopics, interviewMessages, pageSnapshots, runs, runSteps, sites, siteWritingProfiles, user } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";

const ORIGIN = "https://brew.example";
const MODEL = { id: "m" } as unknown as LanguageModel;
type Generate = typeof generateText;
type Call = { system: string; prompt: string; maxOutputTokens: number };

let db: Db;
let siteId: string;
let runId: string;
let articleId: string;

const QUOTE = "We toss anything older than two weeks.";
const VOICE = "Tone\n- warm\nSample sentences (verbatim from pages)\n- We roast on Tuesdays.\n- Come say hi.\nWords to avoid\n- synergy";

const DRAFT =
  `<h2>How long does cold brew keep?</h2><p>Cold brew keeps for 14 days in the fridge. See our <a href="${ORIGIN}/guides/storage">storage guide</a>.</p>` +
  `<p>Our owner says: "${QUOTE}"</p>`;
const HUMANIZED =
  `<h2>How long does cold brew keep?</h2><p>Cold brew lasts 14 days in the fridge. Our <a href="${ORIGIN}/guides/storage">storage guide</a> has more.</p>` +
  `<p>Our owner says: "${QUOTE}"</p>`;
const REVIEWED = `<p>Short answer: 14 days.</p>${HUMANIZED}`;

const CHECKLIST = [{ item: "No keyword stuffing", pass: true, note: "Fine." }];

function words(n: number) {
  return Array.from({ length: n }, (_, i) => `w${i}`).join(" ");
}

function snap(path: string, over: Partial<PageSnapshot> = {}): PageSnapshot {
  return {
    url: `${ORIGIN}${path}`, status: 200, redirectChain: [], contentType: "text/html", title: null, metaDescription: null,
    canonical: null, robotsMeta: null, xRobotsTag: null, h1: [], h2: [], h3: [], wordCount: 1_000, textSample: words(1_000), internalLinks: [],
    externalLinks: [], images: [], jsonLd: [], hreflang: [], lang: "en", contentHash: path, isHttps: true, mixedContent: [], truncated: false, ...over,
  };
}

async function crawlRun(pages: PageSnapshot[]) {
  const at = new Date("2026-12-10T00:00:00Z");
  const [r] = await db.insert(runs).values({ siteId, type: "audit", mode: "free", status: "succeeded", tokenBudget: 0, startedAt: at, finishedAt: at }).returning();
  await db.insert(pageSnapshots).values(pages.map((p) => ({ runId: r.id, url: p.url, data: p })));
}

type Answers = Partial<Record<"voice" | "profile" | "brief" | "draft" | "humanize" | "review" | "seo", unknown | Error>>;

const defaults = (): Required<Answers> => ({
  voice: { voice: "Tone\n- friendly", storyFacts: "- Founded in 2019." },
  profile: { voiceNotes: "- Says 'toss' a lot.", storyAdditions: "- Throws out cold brew after two weeks." },
  brief: {
    angle: "Freshness first",
    summaryPoint: "Cold brew keeps 14 days.",
    outline: [{ heading: "How long does cold brew keep?", level: 2, notes: "Answer first." }],
    useFromOwner: [QUOTE],
    internalLinks: [
      { url: `${ORIGIN}/guides/storage`, anchor: "storage guide" },
      { url: "https://evil.example/x", anchor: "elsewhere" },
      { url: `${ORIGIN}/not-crawled`, anchor: "ghost" },
    ],
  },
  draft: { html: DRAFT },
  humanize: { html: HUMANIZED },
  review: { html: REVIEWED, checklist: CHECKLIST },
  seo: { title: "How long does cold brew keep?", metaDescription: "Cold brew keeps 14 days in the fridge.", slug: "how-long-does-cold-brew-keep" },
});

/** Answers each call by its step's system prompt, so the step order is checked, not assumed. */
function fakeGenerate(over: Answers = {}) {
  const answers = { ...defaults(), ...over };
  const calls: (Call & { step: string })[] = [];
  const bySystem = new Map<string, keyof Answers>([
    [VOICE_SYSTEM, "voice"],
    [PROFILE_UPDATE_SYSTEM, "profile"],
    [BRIEF_SYSTEM, "brief"],
    [DRAFT_SYSTEM, "draft"],
    [HUMANIZE_SYSTEM, "humanize"],
    [REVIEW_SYSTEM, "review"],
    [SEO_SYSTEM, "seo"],
  ]);
  const generate = vi.fn(async (opts: Call) => {
    const step = bySystem.get(opts.system);
    if (!step) throw new Error("unknown system prompt");
    calls.push({ ...opts, step });
    const answer = answers[step];
    if (answer instanceof Error) throw answer;
    return { output: answer, usage: { inputTokens: 100, outputTokens: 100 } };
  }) as unknown as Generate;
  return { generate, calls };
}

const write = (generate: Generate, over: Partial<Parameters<typeof writeArticle>[1]> = {}): Promise<WriteOutcome> =>
  writeArticle(db, {
    siteId,
    accountId: "acct",
    articleId,
    runId,
    budget: new TokenBudget(ARTICLE_TOKEN_BUDGET),
    model: MODEL,
    generate,
    now: () => new Date("2026-12-15T10:00:00Z"),
    ...over,
  });

async function stepNames(): Promise<string[]> {
  const rows = await db.select({ name: runSteps.name }).from(runSteps).where(eq(runSteps.runId, runId)).orderBy(asc(runSteps.createdAt));
  return rows.map((r) => r.name);
}

async function builtVoice(voice = VOICE, story = "- We started in a garage.") {
  await db.insert(siteWritingProfiles).values({ siteId, voice, story, voiceBuiltAt: new Date("2026-12-01T00:00:00Z"), updatedAt: new Date() });
}

async function transcript(messages: { role: "assistant" | "owner"; content: string }[]) {
  let t = Date.parse("2026-12-14T10:00:00Z");
  for (const m of messages) await db.insert(interviewMessages).values({ articleId, ...m, createdAt: new Date((t += 1_000)) });
}

beforeEach(async () => {
  db = await createTestDb();
  await db.insert(user).values({ id: "acct", name: "Owner", email: "owner@brew.example", emailVerified: true });
  const [s] = await db.insert(sites).values({ accountId: "acct", url: `${ORIGIN}/`, domain: "brew.example" }).returning();
  siteId = s.id;
  const [t] = await db
    .insert(articleTopics)
    .values({ siteId, title: "How long does cold brew keep", targetQuery: "how long does cold brew last", queryKey: "how long does cold brew last", intent: "informational", source: "ai", status: "accepted" })
    .returning();
  const [a] = await db.insert(articles).values({ siteId, topicId: t.id, status: "writing" }).returning();
  articleId = a.id;
  const [r] = await db
    .insert(runs)
    .values({ siteId, type: "article", mode: "paid", status: "running", tokenBudget: ARTICLE_TOKEN_BUDGET, startedAt: new Date(), articleId })
    .returning();
  runId = r.id;
  await db.insert(aiCredentials).values({ accountId: "acct", provider: "anthropic", model: "m", keyEnc: "x", keyLast4: "abcd", validatedAt: new Date() });
  await crawlRun([snap("/", { lang: "en-GB" }), snap("/guides/storage"), snap("/gone", { status: 404 })]);
});

describe("writeArticle", () => {
  it("runs the steps in order and returns a ready article", async () => {
    await builtVoice();
    const { generate, calls } = fakeGenerate();
    const out = await write(generate);
    expect(await stepNames()).toEqual(["brief", "draft", "article_humanize", "self_review", "seo_pass"]);
    expect(calls.map((c) => c.step)).toEqual(["brief", "draft", "humanize", "review", "seo"]);
    expect(out).toMatchObject({
      status: "ready",
      title: "How long does cold brew keep?",
      metaDescription: "Cold brew keeps 14 days in the fridge.",
      slug: "how-long-does-cold-brew-keep",
      html: REVIEWED,
      checklist: expect.arrayContaining([{ item: "No keyword stuffing", pass: true, note: "Fine." }]),
    });
    // The homepage's crawled lang is the article language when the site sets none.
    expect(calls.find((c) => c.step === "draft")?.prompt).toContain("en-GB");
    // No transcript: the humanize voice sample is the voice file's sample sentences.
    const humanize = calls.find((c) => c.step === "humanize")!.prompt;
    expect(humanize).toContain("We roast on Tuesdays.");
    expect(humanize).not.toContain("synergy");
  });

  it("returns the six review checklist items, in order", async () => {
    await builtVoice();
    const out = await write(fakeGenerate().generate);
    if (out.status !== "ready") throw new Error(out.status);
    expect(out.checklist.map((c) => c.item)).toEqual([
      "Answer-first summary of 40–70 words at the top",
      "Question-shaped FAQ headings where natural",
      "No invented statistics, quotes or first-hand claims",
      "No keyword stuffing",
      "Written in en-GB",
      "Internal links present",
    ]);
    expect(out.checklist[3]).toEqual({ item: "No keyword stuffing", pass: true, note: "Fine." });
    expect(out.checklist[0]).toMatchObject({ pass: false });
  });

  it("bootstraps the voice first when never built", async () => {
    const { generate, calls } = fakeGenerate();
    const out = await write(generate);
    expect(out.status).toBe("ready");
    expect(await stepNames()).toEqual(["voice_bootstrap", "brief", "draft", "article_humanize", "self_review", "seo_pass"]);
    expect((await getProfile(db, siteId)).voiceBuiltAt).not.toBeNull();
    expect(calls.find((c) => c.step === "brief")?.prompt).toContain("Founded in 2019.");
  });

  it("a voice bootstrap that fails stops the article", async () => {
    const { generate } = fakeGenerate({ voice: new Error("boom") });
    expect(await write(generate)).toEqual({ status: "failed" });
    expect(await stepNames()).toEqual(["voice_bootstrap"]);
  });

  it("appends interview learnings to the story file before the brief", async () => {
    await builtVoice();
    await transcript([
      { role: "assistant", content: "How long do you keep cold brew?" },
      { role: "owner", content: `Two weeks max. "${QUOTE}"` },
    ]);
    const { generate, calls } = fakeGenerate();
    const out = await write(generate);
    expect(out.status).toBe("ready");
    expect(await stepNames()).toEqual(["profile_update", "brief", "draft", "article_humanize", "self_review", "seo_pass"]);
    const p = await getProfile(db, siteId);
    expect(p.story).toContain("<!-- added from interview: How long does cold brew keep, 2026-12-15 -->\n- Throws out cold brew after two weeks.");
    expect(p.voice).toContain("- Says 'toss' a lot.");
    expect(calls[0].prompt).toContain("Two weeks max.");
    expect(calls.find((c) => c.step === "brief")?.prompt).toContain("Throws out cold brew after two weeks.");
    // The owner's answers are the humanize voice sample, and their quotes must survive.
    const humanize = calls.find((c) => c.step === "humanize")!.prompt;
    expect(humanize).toContain(`<owner_writing_sample>\nTwo weeks max.`);
    expect(humanize).toContain(`<owner_quotes>\n- ${QUOTE}`);
    expect(humanize).not.toContain("We roast on Tuesdays.");
  });

  it("a Trigger retry of the same run appends the interview learnings once", async () => {
    await builtVoice();
    await transcript([{ role: "owner", content: "Two weeks max." }]);
    // The first attempt learned from the interview, then failed later on.
    const first = fakeGenerate({ draft: new Error("provider down") });
    expect((await write(first.generate)).status).toBe("failed");
    const { generate, calls } = fakeGenerate();
    expect((await write(generate)).status).toBe("ready");
    expect(calls.some((c) => c.step === "profile")).toBe(false);
    const story = (await getProfile(db, siteId)).story;
    expect(story.split("Throws out cold brew after two weeks.")).toHaveLength(2);
    // The second attempt still writes from the updated story file.
    expect(calls.find((c) => c.step === "brief")?.prompt).toContain("Throws out cold brew after two weeks.");
  });

  it("skips profile_update on rewrite", async () => {
    await builtVoice();
    await transcript([{ role: "owner", content: "Two weeks max." }]);
    const { generate } = fakeGenerate();
    expect((await write(generate, { rewrite: true })).status).toBe("ready");
    expect(await stepNames()).toEqual(["brief", "draft", "article_humanize", "self_review", "seo_pass"]);
    expect((await getProfile(db, siteId)).story).toBe("- We started in a garage.");
  });

  it("self-review rewrite that loses a quote keeps the humanized html", async () => {
    await builtVoice();
    await transcript([{ role: "owner", content: `"${QUOTE}"` }]);
    const lost = REVIEWED.replace(QUOTE, "We throw out old stuff.");
    const { generate } = fakeGenerate({ review: { html: lost, checklist: CHECKLIST } });
    const out = await write(generate);
    expect(out).toMatchObject({ status: "ready", html: HUMANIZED });
    if (out.status !== "ready") throw new Error(out.status);
    expect(out.checklist[3]).toEqual({ item: "No keyword stuffing", pass: true, note: "Fine." });
  });

  it("drops brief internal links that are not crawled URLs of the site", async () => {
    await builtVoice();
    const { generate, calls } = fakeGenerate();
    const out = await write(generate);
    if (out.status !== "ready") throw new Error(out.status);
    expect(out.brief.internalLinks).toEqual([{ url: `${ORIGIN}/guides/storage`, anchor: "storage guide" }]);
    const draft = calls.find((c) => c.step === "draft")!.prompt;
    expect(draft).toContain(`${ORIGIN}/guides/storage`);
    expect(draft).not.toContain("evil.example");
    expect(draft).not.toContain("not-crawled");
    // Only live pages are offered to the brief.
    expect(calls.find((c) => c.step === "brief")!.prompt).not.toContain(`${ORIGIN}/gone`);
  });

  describe("supported page", () => {
    const SUPPORT = `${ORIGIN}/products/cold-brew-kit`;
    const support = () => db.update(articleTopics).set({ supportsUrl: SUPPORT });

    it("the brief always links the supported page, first, with the target query as anchor", async () => {
      await support();
      await builtVoice();
      const { generate, calls } = fakeGenerate();
      const out = await write(generate);
      if (out.status !== "ready") throw new Error(out.status);
      expect(out.brief.internalLinks[0]).toEqual({ url: SUPPORT, anchor: "how long does cold brew last" });
      expect(out.brief.internalLinks).toHaveLength(2);
      const brief = calls.find((c) => c.step === "brief")!.prompt;
      expect(brief).toContain(SUPPORT);
      expect(brief).toContain("must link");
    });

    it("counts within the link limit and is not duplicated when the model returns it", async () => {
      await support();
      await db.delete(pageSnapshots);
      await crawlRun([snap("/"), snap("/products/cold-brew-kit"), ...Array.from({ length: 8 }, (_, i) => snap(`/p${i}`))]);
      await builtVoice();
      const links = [{ url: SUPPORT, anchor: "the kit" }, ...Array.from({ length: 8 }, (_, i) => ({ url: `${ORIGIN}/p${i}`, anchor: `page ${i}` }))];
      const out = await write(fakeGenerate({ brief: { ...(defaults().brief as object), internalLinks: links } }).generate);
      if (out.status !== "ready") throw new Error(out.status);
      expect(out.brief.internalLinks).toHaveLength(6);
      expect(out.brief.internalLinks.filter((l) => l.url === SUPPORT)).toHaveLength(1);
      expect(out.brief.internalLinks[0].url).toBe(SUPPORT);
    });

    it("is not duplicated when the model returns it as a slash or www variant", async () => {
      await support();
      await db.delete(pageSnapshots);
      const variant = SUPPORT.replace("://", "://www.") + "/";
      await crawlRun([snap("/"), snap("/p0"), snap("/products/cold-brew-kit", { url: variant })]);
      await builtVoice();
      const links = [
        { url: variant, anchor: "the kit" },
        { url: `${ORIGIN}/p0`, anchor: "page 0" },
        { url: `${ORIGIN}/p0/`, anchor: "page 0 again" },
      ];
      const out = await write(fakeGenerate({ brief: { ...(defaults().brief as object), internalLinks: links } }).generate);
      if (out.status !== "ready") throw new Error(out.status);
      expect(out.brief.internalLinks.map((l) => l.url)).toEqual([SUPPORT, `${ORIGIN}/p0`]);
    });

    it("a supported page that is not crawled survives the link unwrapping", async () => {
      await support();
      await builtVoice();
      const body = `<p>Short answer: 14 days. Try <a href="${SUPPORT}">our kit</a> or <a href="${ORIGIN}/made-up-page">this</a>.</p>`;
      const out = await write(fakeGenerate({ draft: { html: body }, humanize: { html: body }, review: { html: body, checklist: CHECKLIST } }).generate);
      if (out.status !== "ready") throw new Error(out.status);
      expect(out.html).toBe(`<p>Short answer: 14 days. Try <a href="${SUPPORT}">our kit</a> or this.</p>`);
    });
  });

  it("keeps the first 6 crawled brief links when the model returns more", async () => {
    await db.delete(pageSnapshots);
    await crawlRun([snap("/"), ...Array.from({ length: 8 }, (_, i) => snap(`/p${i}`))]);
    await builtVoice();
    const links = [
      { url: `${ORIGIN}/nope`, anchor: "ghost" },
      ...Array.from({ length: 8 }, (_, i) => ({ url: `${ORIGIN}/p${i}`, anchor: `page ${i}` })),
    ];
    const brief = { ...(defaults().brief as object), internalLinks: links };
    // The schema itself takes any number of links, so an extra one never fails the paid step.
    expect(briefSchema.safeParse(brief).success).toBe(true);
    const out = await write(fakeGenerate({ brief }).generate);
    if (out.status !== "ready") throw new Error(out.status);
    expect(out.brief.internalLinks.map((l) => l.url)).toEqual(Array.from({ length: 6 }, (_, i) => `${ORIGIN}/p${i}`));
  });

  it("unwraps invented same-site links in the final html and keeps crawled and external ones", async () => {
    await builtVoice();
    const body =
      `<p>Short answer: 14 days. Read <a href="${ORIGIN}/made-up-page">our made-up guide</a>, ` +
      `<a href="${ORIGIN}/guides/storage/?utm=x#top">storage guide</a>, <a href="/guides/storage">relative storage</a>, ` +
      `<a href="/invented">relative invented</a> and <a href="https://other.example/page">an outside source</a>.</p>`;
    const { generate } = fakeGenerate({ draft: { html: body }, humanize: { html: body }, review: { html: body, checklist: CHECKLIST } });
    const out = await write(generate);
    if (out.status !== "ready") throw new Error(out.status);
    expect(out.html).toBe(
      `<p>Short answer: 14 days. Read our made-up guide, ` +
        `<a href="${ORIGIN}/guides/storage/?utm=x#top">storage guide</a>, <a href="/guides/storage">relative storage</a>, ` +
        `relative invented and <a href="https://other.example/page">an outside source</a>.</p>`,
    );
  });

  it("sanitizes the article and falls back to a slug from the title", async () => {
    await builtVoice();
    const { generate } = fakeGenerate({
      review: { html: `${REVIEWED}<script>alert(1)</script>`, checklist: CHECKLIST },
      seo: { title: "Cold <b>brew</b> shelf life", metaDescription: "Keeps 14 days.", slug: "!!" },
    });
    const out = await write(generate);
    expect(out).toMatchObject({ status: "ready", html: REVIEWED, title: "Cold brew shelf life", slug: "cold-brew-shelf-life" });
  });

  it("uses the site's article language when set", async () => {
    await builtVoice();
    await db.update(sites).set({ articleLanguage: "de" }).where(eq(sites.id, siteId));
    const { generate, calls } = fakeGenerate();
    await write(generate);
    expect(calls.find((c) => c.step === "draft")?.prompt).toContain("Article language: de");
  });

  it("a failed draft step fails the article", async () => {
    await builtVoice();
    const { generate } = fakeGenerate({ draft: new Error("provider down") });
    expect(await write(generate)).toEqual({ status: "failed" });
    expect(await stepNames()).toEqual(["brief", "draft"]);
  });

  it("budget exhaustion returns budget_hit", async () => {
    await builtVoice();
    const { generate } = fakeGenerate();
    expect(await write(generate, { budget: new TokenBudget(ARTICLE_TOKEN_BUDGET, ARTICLE_TOKEN_BUDGET - 100) })).toEqual({ status: "budget_hit" });
  });

  it("no key and over the monthly cap stop before any AI call", async () => {
    await builtVoice();
    const { generate } = fakeGenerate();
    expect(await write(generate, { model: null })).toEqual({ status: "no_key" });
    await db.update(aiCredentials).set({ monthlyTokenCap: 100_000 }).where(eq(aiCredentials.accountId, "acct"));
    expect(await write(generate)).toEqual({ status: "over_cap" });
    expect(generate).not.toHaveBeenCalled();
  });

  it("has a progress label for every step", () => {
    expect(WRITE_STEP_LABELS).toEqual({
      voice_bootstrap: "Reading your site",
      profile_update: "Updating your story file",
      brief: "Planning",
      draft: "Writing",
      article_humanize: "Making it sound like you",
      self_review: "Checking",
      seo_pass: "Final touches",
    });
  });
});
