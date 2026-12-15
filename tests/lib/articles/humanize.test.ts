import type { generateText, LanguageModel } from "ai";
import { describe, expect, it, vi } from "vitest";
import { TokenBudget } from "@/lib/ai/budget";
import type { StepRecorder } from "@/lib/ai/run-ai-step";
import { HUMANIZE_STEP, HUMANIZE_SYSTEM, humanizeArticle, humanizePrompt, ownerQuotes, rewriteProblem } from "@/lib/articles/humanize";
import { HUMANIZER_SKILL } from "@/lib/articles/humanizer-skill";

const MODEL = { id: "m" } as unknown as LanguageModel;
type Generate = typeof generateText;
type Call = { system: string; prompt: string; maxOutputTokens: number };

const DRAFT =
  '<h2>How long does cold brew keep?</h2><p>Cold brew keeps for 14 days in the fridge. It\'s not just coffee, it\'s a ritual. See our <a href="/guides/storage">storage guide</a>.</p>' +
  '<p>Our owner says: "We toss anything older than two weeks." Since 2019 we have served 1,217 customers.</p>';

function fake(html: string | Error) {
  const calls: Call[] = [];
  const generate = vi.fn(async (opts: Call) => {
    calls.push(opts);
    if (html instanceof Error) throw html;
    return { output: { html }, usage: { inputTokens: 100, outputTokens: 100 } };
  }) as unknown as Generate;
  return { generate, calls };
}

const recorder = (): StepRecorder & { steps: { name: string; status: string }[] } => {
  const steps: { name: string; status: string }[] = [];
  return { steps, record: async (s) => void steps.push({ name: s.name, status: s.status }) };
};

const run = (generate: Generate, over: Partial<Parameters<typeof humanizeArticle>[0]> = {}) =>
  humanizeArticle({
    runId: "r1",
    budget: new TokenBudget(100_000),
    model: MODEL,
    recorder: recorder(),
    html: DRAFT,
    language: "en",
    quotes: ["We toss anything older than two weeks."],
    generate,
    ...over,
  });

const GOOD =
  '<h2>How long does cold brew keep?</h2><p>Cold brew keeps for 14 days in the fridge. Our <a href="/guides/storage">storage guide</a> has the details.</p>' +
  '<p>Our owner says: "We toss anything older than two weeks." We have served 1217 customers since 2019.</p>';

describe("humanizeArticle", () => {
  it("sends the vendored Humanizer skill as instructions and the draft as material", async () => {
    const { generate, calls } = fake(GOOD);
    await run(generate);
    expect(HUMANIZER_SKILL).toContain("# Humanizer");
    expect(calls[0].system).toBe(HUMANIZE_SYSTEM);
    expect(calls[0].system).toContain(HUMANIZER_SKILL);
    expect(calls[0].prompt).toContain(`<article>\n${DRAFT}\n</article>`);
    expect(calls[0].prompt).toContain("We toss anything older than two weeks.");
  });

  it("returns the sanitized rewrite when it keeps links, numbers and quotes", async () => {
    const { generate } = fake(GOOD + "<script>alert(1)</script>");
    const res = await run(generate);
    expect(res.status).toBe("humanized");
    expect(res.html).toBe(GOOD);
  });

  it("records the step under its own name", async () => {
    const rec = recorder();
    await run(fake(GOOD).generate, { recorder: rec });
    expect(rec.steps).toEqual([{ name: HUMANIZE_STEP, status: "ok" }]);
  });

  it("keeps the draft when the rewrite drops a link", async () => {
    const res = await run(fake(GOOD.replace('<a href="/guides/storage">storage guide</a>', "storage guide")).generate);
    expect(res).toEqual({ status: "kept_draft", html: DRAFT, reason: "lost_link" });
  });

  it("keeps the draft when a number changes", async () => {
    const res = await run(fake(GOOD.replace("14 days", "two weeks")).generate);
    expect(res).toMatchObject({ status: "kept_draft", reason: "lost_number" });
  });

  it("keeps the draft when an owner quote is reworded", async () => {
    const res = await run(fake(GOOD.replace("We toss anything older than two weeks.", "We throw out old batches.")).generate);
    expect(res).toMatchObject({ status: "kept_draft", reason: "lost_quote" });
  });

  it("keeps the draft when the provider fails, and on an empty budget makes no call", async () => {
    expect(await run(fake(new Error("boom")).generate)).toMatchObject({ status: "kept_draft", reason: "failed" });
    const { generate } = fake(GOOD);
    expect(await run(generate, { budget: new TokenBudget(10) })).toMatchObject({ status: "kept_draft", reason: "budget" });
    expect(generate).not.toHaveBeenCalled();
  });

  it("reports unchanged when the model returns the draft", async () => {
    expect((await run(fake(DRAFT).generate)).status).toBe("unchanged");
  });
});

describe("rewriteProblem", () => {
  it("treats curly and straight quotes as the same quote", () => {
    expect(rewriteProblem('<p>"Hi there," she said. 3 cups.</p>', "<p>“Hi there,” she said. 3 cups.</p>", ['"Hi there,"'])).toBeNull();
  });
  it("refuses a rewrite under half the draft's length", () => {
    expect(rewriteProblem(`<p>${"word ".repeat(100)}</p>`, "<p>word word</p>")).toBe("too_short");
  });
});

describe("humanizePrompt", () => {
  it("includes the voice sample only when given", () => {
    expect(humanizePrompt({ html: "<p>x</p>", language: "en" })).not.toContain("owner_writing_sample");
    expect(humanizePrompt({ html: "<p>x</p>", language: "en", voiceSample: "I roast on Tuesdays." })).toContain("I roast on Tuesdays.");
  });
});

describe("ownerQuotes", () => {
  it("takes text inside straight or curly double quotes, 8–300 characters", () => {
    const answers = [
      'I always say "We toss anything older than two weeks." to new staff.',
      "Customers tell us “best cold brew in town, honestly” all the time.",
      'Too short: "ok then". Too long: "' + "x".repeat(301) + '"',
      'Exactly eight: "abcdefgh" and three hundred: "' + "y".repeat(300) + '"',
    ];
    expect(ownerQuotes(answers)).toEqual([
      "We toss anything older than two weeks.",
      "best cold brew in town, honestly",
      "abcdefgh",
      "y".repeat(300),
    ]);
  });

  it("is empty without quotes and drops repeats", () => {
    expect(ownerQuotes(["No quotes here."])).toEqual([]);
    expect(ownerQuotes(['"same quote here"', '"same quote here"'])).toEqual(["same quote here"]);
  });
});
