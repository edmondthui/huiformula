import { NoObjectGeneratedError, type generateText } from "ai";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { TokenBudget } from "@/lib/ai/budget";
import {
  dbStepRecorder,
  runAiStep,
  type RunAiStepArgs,
  type StepRecorder,
} from "@/lib/ai/run-ai-step";
import { runs, runSteps, sites } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";

const schema = z.object({ title: z.string() });
type Generate = typeof generateText;

const usage = (inputTokens: number, outputTokens: number) => ({ inputTokens, outputTokens });

function okResult(output: unknown, u = usage(10, 5)) {
  return { output, usage: u } as unknown as Awaited<ReturnType<Generate>>;
}

function schemaError(u = usage(10, 5)) {
  return new NoObjectGeneratedError({
    message: "bad json",
    response: { id: "r", timestamp: new Date(), modelId: "m" },
    usage: u as never,
    finishReason: "stop",
  });
}

/** system "sys" (1 token) + prompt "prompt" (2 tokens) + maxOutputTokens = the step estimate. */
function setup(generate: Generate, budget = new TokenBudget(10_000), estimate = 500) {
  const steps: Parameters<StepRecorder["record"]>[0][] = [];
  const recorder: StepRecorder = {
    record: async (s) => {
      steps.push(s);
    },
  };
  const args: RunAiStepArgs<z.infer<typeof schema>> = {
    name: "summarize",
    runId: "run-1",
    budget,
    model: "test-model" as never,
    schema,
    system: "sys",
    prompt: "prompt",
    maxOutputTokens: estimate - 3,
    recorder,
    generate,
  };
  return { args, steps, budget };
}

describe("runAiStep", () => {
  it("skips without calling when budget insufficient", async () => {
    const generate = vi.fn();
    const { args, steps } = setup(generate as never, new TokenBudget(100), 500);
    const result = await runAiStep(args);
    expect(result).toEqual({ status: "skipped_budget" });
    expect(generate).not.toHaveBeenCalled();
    expect(steps).toEqual([
      { runId: "run-1", name: "summarize", status: "skipped_budget", inputTokens: 0, outputTokens: 0 },
    ]);
  });

  it("returns ok and records usage", async () => {
    const generate = vi.fn().mockResolvedValue(okResult({ title: "Hi" }));
    const { args, steps, budget } = setup(generate as never);
    const result = await runAiStep(args);
    expect(result).toEqual({ status: "ok", value: { title: "Hi" } });
    expect(steps).toEqual([
      { runId: "run-1", name: "summarize", status: "ok", inputTokens: 10, outputTokens: 5 },
    ]);
    expect(budget.remaining).toBe(10_000 - 15);
  });

  it("treats undefined usage as 0", async () => {
    const generate = vi
      .fn()
      .mockResolvedValue(okResult({ title: "Hi" }, { inputTokens: undefined, outputTokens: 7 } as never));
    const { args, steps } = setup(generate as never);
    await runAiStep(args);
    expect(steps[0]).toMatchObject({ inputTokens: 0, outputTokens: 7 });
  });

  it("retries once on schema failure then succeeds", async () => {
    const generate = vi
      .fn()
      .mockRejectedValueOnce(schemaError(usage(10, 5)))
      .mockResolvedValueOnce(okResult({ title: "Fixed" }, usage(20, 6)));
    const { args, steps, budget } = setup(generate as never);
    const result = await runAiStep(args);
    expect(result).toEqual({ status: "ok", value: { title: "Fixed" } });
    expect(generate).toHaveBeenCalledTimes(2);
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ status: "ok", inputTokens: 30, outputTokens: 11 });
    expect(budget.remaining).toBe(10_000 - 41);
  });

  it("fails after two malformed outputs and never fabricates", async () => {
    const generate = vi
      .fn()
      .mockRejectedValueOnce(schemaError())
      .mockRejectedValueOnce(schemaError());
    const { args } = setup(generate as never);
    const result = await runAiStep(args);
    expect(result).toEqual({ status: "failed", reason: expect.any(String) });
    expect("value" in result).toBe(false);
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it("accepts transform schemas without re-parsing or retrying", async () => {
    const transformed = z.object({ title: z.string() }).transform((v) => ({ title: v.title.toUpperCase() }));
    const generate = vi.fn().mockResolvedValue(okResult({ title: "HI" }));
    const { args } = setup(generate as never);
    const result = await runAiStep({ ...args, schema: transformed as never });
    expect(result).toEqual({ status: "ok", value: { title: "HI" } });
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("rejects when the recorder throws, recording once and keeping the budget charged", async () => {
    const generate = vi.fn().mockResolvedValue(okResult({ title: "Hi" }));
    const { args, budget } = setup(generate as never);
    const record = vi.fn().mockRejectedValue(new Error("db down"));
    await expect(runAiStep({ ...args, recorder: { record } })).rejects.toThrow("db down");
    expect(record).toHaveBeenCalledTimes(1);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(budget.remaining).toBe(10_000 - 15);
  });

  it("counts tokens from failed attempts", async () => {
    const generate = vi
      .fn()
      .mockRejectedValueOnce(schemaError(usage(10, 5)))
      .mockRejectedValueOnce(schemaError(usage(12, 3)));
    const { args, steps, budget } = setup(generate as never);
    const result = await runAiStep(args);
    expect(result.status).toBe("failed");
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ status: "failed", inputTokens: 22, outputTokens: 8 });
    expect(budget.remaining).toBe(10_000 - 30);
  });

  it("does not retry when the budget cannot cover another attempt", async () => {
    const generate = vi.fn().mockRejectedValue(schemaError(usage(300, 100)));
    const { args, steps } = setup(generate as never, new TokenBudget(800), 500);
    const result = await runAiStep(args);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ status: "failed", reason: expect.stringMatching(/budget exhausted on retry/) });
    expect(steps[0]).toMatchObject({ status: "failed", inputTokens: 300, outputTokens: 100 });
  });

  it("provider 401 is failed without retry and the reason is sanitized", async () => {
    const generate = vi.fn().mockRejectedValue(new Error("401 Unauthorized for key sk-abc123XYZ"));
    const { args, steps } = setup(generate as never);
    const result = await runAiStep(args);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("failed");
    expect(JSON.stringify(result)).not.toContain("sk-abc123XYZ");
    // No usage reported: the estimate is charged (the provider may have billed the call).
    expect(steps[0]).toMatchObject({ status: "failed", inputTokens: 500, outputTokens: 0 });
    expect(steps[0].error).toContain("401");
  });

  it("estimate comes from the actual system + prompt + maxOutputTokens", async () => {
    const generate = vi.fn().mockResolvedValue(okResult({ title: "Hi" }));
    const { args, steps } = setup(generate as never, new TokenBudget(1_000));
    // 3,000 ASCII chars of prompt = 1,000 tokens; + 1 (system) + 10 output > 1,000.
    const result = await runAiStep({ ...args, prompt: "p".repeat(3_000), maxOutputTokens: 10 });
    expect(result).toEqual({ status: "skipped_budget" });
    expect(generate).not.toHaveBeenCalled();
    expect(steps[0]).toMatchObject({ status: "skipped_budget" });
  });

  it("CJK prompt text counts one token per character", async () => {
    const generate = vi.fn().mockResolvedValue(okResult({ title: "Hi" }));
    const { args } = setup(generate as never, new TokenBudget(1_000));
    const result = await runAiStep({ ...args, prompt: "語".repeat(990), maxOutputTokens: 10 });
    expect(result).toEqual({ status: "skipped_budget" });
  });

  it("passes maxOutputTokens to the model call", async () => {
    const generate = vi.fn().mockResolvedValue(okResult({ title: "Hi" }));
    const { args } = setup(generate as never);
    await runAiStep({ ...args, maxOutputTokens: 321 });
    expect(generate.mock.calls[0]![0]).toMatchObject({ maxOutputTokens: 321 });
  });

  it("a schema failure without reported usage charges the estimate", async () => {
    const generate = vi
      .fn()
      .mockRejectedValueOnce(
        new NoObjectGeneratedError({
          message: "no output",
          response: { id: "r", timestamp: new Date(), modelId: "m" },
          usage: undefined as never,
          finishReason: "length",
        }),
      )
      .mockResolvedValueOnce(okResult({ title: "Fixed" }, usage(20, 6)));
    const { args, steps, budget } = setup(generate as never);
    await runAiStep(args);
    expect(steps[0]).toMatchObject({ status: "ok", inputTokens: 520, outputTokens: 6 });
    expect(budget.remaining).toBe(10_000 - 526);
  });

  it("a provider error charges the estimate to the budget", async () => {
    const generate = vi.fn().mockRejectedValue(new Error("socket hang up"));
    const { args, budget } = setup(generate as never);
    const result = await runAiStep(args);
    expect(result.status).toBe("failed");
    expect(budget.remaining).toBe(10_000 - 500);
  });
});

describe("dbStepRecorder", () => {
  async function seed() {
    const db = await createTestDb();
    const [site] = await db
      .insert(sites)
      .values({ accountId: "a", url: "https://example.com", domain: "example.com" })
      .returning();
    const [run] = await db
      .insert(runs)
      .values({ siteId: site.id, type: "audit", mode: "free", tokenBudget: 1000 })
      .returning();
    return { db, run };
  }

  it("inserts a step and increments runs.tokensUsed cumulatively", async () => {
    const { db, run } = await seed();
    const recorder = dbStepRecorder(db);
    await recorder.record({ runId: run.id, name: "a", status: "ok", inputTokens: 10, outputTokens: 5 });
    await recorder.record({
      runId: run.id,
      name: "b",
      status: "failed",
      inputTokens: 3,
      outputTokens: 2,
      error: "boom",
    });
    const steps = await db.select().from(runSteps).where(eq(runSteps.runId, run.id));
    expect(steps).toHaveLength(2);
    expect(steps.find((s) => s.name === "b")).toMatchObject({ status: "failed", error: "boom" });
    expect(steps.find((s) => s.name === "a")?.error).toBeNull();
    const [read] = await db.select().from(runs).where(eq(runs.id, run.id));
    expect(read.tokensUsed).toBe(20);
  });

  it("concurrent records do not lose increments", async () => {
    const { db, run } = await seed();
    const recorder = dbStepRecorder(db);
    await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        recorder.record({ runId: run.id, name: `s${i}`, status: "ok", inputTokens: 4, outputTokens: 1 }),
      ),
    );
    const [read] = await db.select().from(runs).where(eq(runs.id, run.id));
    expect(read.tokensUsed).toBe(25);
  });
});
