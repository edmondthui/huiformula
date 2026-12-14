import { generateText, NoObjectGeneratedError, Output, type LanguageModel } from "ai";
import { eq, sql } from "drizzle-orm";
import type { z } from "zod";
import type { Db } from "@/lib/db/client";
import { runs, runSteps } from "@/lib/db/schema";
import type { TokenBudget } from "./budget";
import { sanitizeError } from "./providers";
import { estimateCallTokens } from "./tokens";

export type StepResult<T> =
  | { status: "ok"; value: T }
  | { status: "failed"; reason: string }
  | { status: "skipped_budget" };

export interface StepRecorder {
  record(step: {
    runId: string;
    name: string;
    status: StepResult<unknown>["status"];
    inputTokens: number;
    outputTokens: number;
    error?: string;
  }): Promise<void>;
}

export interface RunAiStepArgs<T> {
  name: string;
  runId: string;
  budget: TokenBudget;
  model: LanguageModel;
  schema: z.ZodType<T>;
  system: string;
  prompt: string;
  /**
   * Hard cap on the model's output, passed to the call. The step's budget estimate is
   * estimateCallTokens(system, prompt, maxOutputTokens), computed from the actual prompt.
   */
  maxOutputTokens: number;
  recorder: StepRecorder;
  /** Injectable for tests. generateObject is deprecated in AI SDK 7; generateText + Output.object replaces it. */
  generate?: typeof generateText;
}

interface Usage {
  inputTokens?: number;
  outputTokens?: number;
}

const MAX_ATTEMPTS = 2;

const hasUsage = (u: Usage | undefined): u is Usage =>
  u !== undefined && (typeof u.inputTokens === "number" || typeof u.outputTokens === "number");

/**
 * The only way any AI call happens. Checks budget before every attempt (estimate = actual
 * system + prompt + maxOutputTokens), accepts only schema-valid output, retries once on
 * schema/parse failure, and never fabricates a value on failure. A failed call that reports
 * no usage is charged its full estimate, since the provider may still have billed it.
 */
export async function runAiStep<T>(args: RunAiStepArgs<T>): Promise<StepResult<T>> {
  const { name, runId, budget, model, schema, system, prompt, maxOutputTokens, recorder } = args;
  const generate = args.generate ?? generateText;
  const estimateTokens = estimateCallTokens(system, prompt, maxOutputTokens);

  const record = (
    status: StepResult<unknown>["status"],
    usage: Usage,
    error?: string,
  ): Promise<void> =>
    recorder.record({
      runId,
      name,
      status,
      inputTokens: usage.inputTokens ?? 0,
      outputTokens: usage.outputTokens ?? 0,
      ...(error === undefined ? {} : { error }),
    });

  if (!budget.canSpend(estimateTokens)) {
    await record("skipped_budget", {});
    return { status: "skipped_budget" };
  }

  const total: Required<Usage> = { inputTokens: 0, outputTokens: 0 };
  const spend = (usage: Usage | undefined): void => {
    const input = usage?.inputTokens ?? 0;
    const output = usage?.outputTokens ?? 0;
    total.inputTokens += input;
    total.outputTokens += output;
    budget.record(input + output);
  };
  const fail = async (message: string): Promise<StepResult<T>> => {
    const reason = sanitizeError(message, []);
    await record("failed", total, reason);
    return { status: "failed", reason };
  };

  let lastMessage = "no output generated";
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (attempt > 1 && !budget.canSpend(estimateTokens)) {
      return fail(`budget exhausted on retry after schema failure: ${lastMessage}`);
    }
    let value: T;
    try {
      const result = await generate({
        model,
        system,
        prompt,
        maxOutputTokens,
        output: Output.object({ schema }),
      });
      spend(result.usage);
      // The SDK has already validated (and transformed) the output against the schema.
      value = result.output as T;
    } catch (err) {
      const reported = (err as { usage?: Usage } | null)?.usage;
      spend(hasUsage(reported) ? reported : { inputTokens: estimateTokens, outputTokens: 0 });
      if (!NoObjectGeneratedError.isInstance(err)) {
        return fail(err instanceof Error ? err.message : "AI call failed");
      }
      lastMessage = err.message;
      continue;
    }
    // Outside the try: a recorder failure must not be treated as a provider error.
    await record("ok", total);
    return { status: "ok", value };
  }
  return fail(`schema validation failed after ${MAX_ATTEMPTS} attempts: ${lastMessage}`);
}

/** Persists a step and bumps runs.tokensUsed atomically (one transaction, SQL-side increment). */
export function dbStepRecorder(db: Db): StepRecorder {
  return {
    async record(step) {
      await db.transaction(async (tx) => {
        await tx.insert(runSteps).values({
          runId: step.runId,
          name: step.name,
          status: step.status,
          inputTokens: step.inputTokens,
          outputTokens: step.outputTokens,
          error: step.error ?? null,
        });
        await tx
          .update(runs)
          .set({ tokensUsed: sql`${runs.tokensUsed} + ${step.inputTokens + step.outputTokens}` })
          .where(eq(runs.id, step.runId));
      });
    },
  };
}

/** The fixed label stored for a failed step's error: provider text can echo the prompt (page text) or key material. */
export function stepErrorLabel(message: string): string {
  if (message.startsWith("schema validation failed")) return "schema validation failed";
  if (message.startsWith("budget exhausted")) return "budget exhausted on retry";
  return "AI call failed";
}

/** Wraps a recorder so failed steps store a fixed label only (runs on the owner's key). */
export function fixedErrorRecorder(base: StepRecorder): StepRecorder {
  return {
    record: (step) => base.record(step.error === undefined ? step : { ...step, error: stepErrorLabel(step.error) }),
  };
}
