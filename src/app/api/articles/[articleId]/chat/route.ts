import { streamText, tool, type LanguageModel } from "ai";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { loadProviderConfig } from "@/lib/ai/credentials";
import { getModel } from "@/lib/ai/providers";
import { finishTurn, prepareTurn, type TurnRefusal } from "@/lib/articles/interview";
import { INTERVIEW_REPLY_TOKENS } from "@/lib/articles/types";
import { getSessionUser } from "@/lib/auth/auth";
import { getSiteEntitlement, hasPaidAccess } from "@/lib/billing/entitlement";
import { db } from "@/lib/db/client";
import { articles, sites } from "@/lib/db/schema";
import { rejectUnlessJsonSameOrigin } from "@/lib/http/request";

/** One reply is at most 600 tokens; a stream that outlives this is cut off (the reaper closes its run). */
export const maxDuration = 60;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const REFUSAL_STATUS: Record<TurnRefusal, number> = {
  not_interviewing: 409,
  busy: 409,
  reply_pending: 409,
  turn_limit: 409,
  paused: 409,
  rate_limited: 429,
  too_long: 400,
  interview_budget: 403,
  over_cap: 403,
  no_key: 403,
};

const error = (code: string, status: number) => Response.json({ error: code }, { status });

/** The owner's writer model: their own key, or HUI's free key when a paying owner has none. Null when none can be loaded. */
async function ownerWriterModel(accountId: string, siteId: string): Promise<LanguageModel | null> {
  try {
    const cfg = await loadProviderConfig(db, accountId, "writer", siteId);
    return cfg ? getModel(cfg) : null;
  } catch (err) {
    // Never the message: it could carry key material.
    console.warn("interview: AI key unavailable", err instanceof Error ? err.name : "unknown");
    return null;
  }
}

/** `{ message: string | null }`; null asks for the opening question. Anything else is invalid. */
async function readMessage(req: Request): Promise<{ message: string | null } | null> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return null;
  }
  if (typeof body !== "object" || body === null || !("message" in body)) return null;
  const { message } = body as { message: unknown };
  if (message === null) return { message: null };
  if (typeof message !== "string" || message.trim() === "") return null;
  return { message };
}

/**
 * POST /api/articles/[articleId]/chat, body `{ message: string | null }`: one interview turn,
 * streamed as plain text. Same-origin JSON only; 401 signed out; 404 unless the article is yours;
 * 403 without paid access; refusals as `{ error }` (409 busy / reply pending / not interviewing / turn limit /
 * paused, 429 rate limited, 400 too long or invalid, 403 interview budget / monthly cap / no key).
 */
export async function POST(req: Request, ctx: RouteContext<"/api/articles/[articleId]/chat">): Promise<Response> {
  const rejected = rejectUnlessJsonSameOrigin(req);
  if (rejected) return rejected;
  const user = await getSessionUser(req.headers);
  if (!user) return error("unauthenticated", 401);

  const { articleId } = await ctx.params;
  if (!UUID.test(articleId)) return error("not_found", 404);
  const [owned] = await db
    .select({ siteId: articles.siteId })
    .from(articles)
    .innerJoin(sites, eq(sites.id, articles.siteId))
    .where(and(eq(articles.id, articleId), eq(sites.accountId, user.id)));
  if (!owned) return error("not_found", 404);
  if (!hasPaidAccess(await getSiteEntitlement(db, user, owned.siteId))) return error("unpaid", 403);

  const body = await readMessage(req);
  if (!body) return error("invalid", 400);
  const model = await ownerWriterModel(user.id, owned.siteId);
  if (!model) return error("no_key", 403);

  const turn = await prepareTurn(db, { articleId, siteId: owned.siteId, accountId: user.id, userId: user.id, message: body.message, now: new Date() });
  if (!turn.ok) return error(turn.refusal, REFUSAL_STATUS[turn.refusal]);

  const finish = async (text: string, usage: { inputTokens?: number; outputTokens?: number } | null, readyToWrite: boolean, failed: boolean) => {
    try {
      await finishTurn(db, { runId: turn.runId, articleId, text, usage, readyToWrite, failed, estimate: turn.estimate });
    } catch (err) {
      // The reaper closes a run left running; error names only.
      console.warn("interview: could not store the turn", err instanceof Error ? err.name : "unknown");
    }
  };

  const result = streamText({
    model,
    instructions: turn.system,
    messages: turn.messages,
    maxOutputTokens: INTERVIEW_REPLY_TOKENS,
    tools: {
      ready_to_write: tool({
        description: "Call this once the owner has given enough to write a strong article (usually after 3 to 6 questions).",
        inputSchema: z.object({}),
      }),
    },
    abortSignal: req.signal,
    onEnd: async (event) => {
      const readyToWrite = event.toolCalls.some((c) => c.toolName === "ready_to_write");
      await finish(event.text, event.totalUsage, readyToWrite, event.finishReason === "error");
    },
    onError: async ({ error: err }) => {
      console.warn("interview: reply failed", err instanceof Error ? err.name : "unknown");
      await finish("", null, false, true);
    },
    onAbort: async () => {
      await finish("", null, false, true);
    },
  });
  return result.toTextStreamResponse({ headers: { "cache-control": "no-store" } });
}
