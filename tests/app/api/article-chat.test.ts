import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { aiCredentials, articleTopics, articles, interviewMessages, runSteps, runs, sites, user } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";

type StreamArgs = {
  instructions: string;
  messages: { role: string; content: string }[];
  maxOutputTokens: number;
  tools: Record<string, unknown>;
  onEnd?: (e: unknown) => Promise<void>;
  onFinish?: (e: unknown) => Promise<void>;
  onError?: (e: { error: unknown }) => Promise<void>;
};

const h = vi.hoisted(() => ({
  db: null as unknown,
  user: null as { id: string; email: string; emailVerified: boolean } | null,
  reply: "Hi! What makes your plush special?",
  readyToWrite: false,
  calls: [] as unknown[],
}));
vi.mock("@/lib/db/client", () => ({ get db() { return h.db; } }));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: async () => h.user }));
vi.mock("@/lib/ai/credentials", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/lib/ai/credentials")>();
  return {
    ...orig,
    // No real ciphertext in tests: any stored row is a usable key.
    loadProviderConfig: async (db: Db, accountId: string) => {
      const [row] = await db.select().from(aiCredentials).where(eq(aiCredentials.accountId, accountId));
      return row ? { provider: row.provider, apiKey: "k", model: row.writerModel ?? row.model } : null;
    },
  };
});
vi.mock("ai", async (importOriginal) => {
  const orig = await importOriginal<typeof import("ai")>();
  return {
    ...orig,
    streamText: (args: StreamArgs) => {
      h.calls.push(args);
      return {
        toTextStreamResponse: () => {
          const text = h.reply;
          const body = new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(new TextEncoder().encode(text));
              const done = args.onEnd ?? args.onFinish;
              await done?.({
                text,
                finishReason: "stop",
                totalUsage: { inputTokens: 50, outputTokens: 20 },
                toolCalls: h.readyToWrite ? [{ toolName: "ready_to_write", input: {} }] : [],
              });
              controller.close();
            },
          });
          return new Response(body, { headers: { "content-type": "text/plain; charset=utf-8" } });
        },
      };
    },
  };
});

const { POST } = await import("@/app/api/articles/[articleId]/chat/route");
const { nextMessageAt } = await import("@/lib/articles/interview");

let db: Db;
let siteId: string;
let articleId: string;

const post = (body: unknown, headers: Record<string, string> = {}, id = articleId) =>
  POST(
    new Request(`https://hui.test/api/articles/${id}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", host: "hui.test", ...headers },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ articleId: id }) },
  );

beforeEach(async () => {
  process.env.HUI_BETA_EMAILS = "beta@example.com";
  h.calls = [];
  h.readyToWrite = false;
  db = await createTestDb();
  h.db = db;
  h.user = { id: "acct", email: "beta@example.com", emailVerified: true };
  await db.insert(user).values({ id: "acct", name: "Owner", email: "beta@example.com", emailVerified: true });
  const [s] = await db.insert(sites).values({ accountId: "acct", url: "https://shop.example/", domain: "shop.example" }).returning();
  siteId = s.id;
  const [t] = await db
    .insert(articleTopics)
    .values({ siteId, title: "How to wash a plush", targetQuery: "wash plush", queryKey: "wash plush", intent: "informational", source: "manual", status: "accepted" })
    .returning();
  const [a] = await db.insert(articles).values({ siteId, topicId: t.id, status: "interviewing" }).returning();
  articleId = a.id;
  await db.insert(aiCredentials).values({ accountId: "acct", provider: "anthropic", model: "m", keyEnc: "x", keyLast4: "abcd", validatedAt: new Date() });
});

const transcript = () => db.select().from(interviewMessages).where(eq(interviewMessages.articleId, articleId));

describe("POST /api/articles/[articleId]/chat", () => {
  it("streams a reply and stores both messages", async () => {
    await db.insert(interviewMessages).values({ articleId, role: "assistant", content: "What do you sell?" });
    const res = await post({ message: "Handmade plush toys." });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(h.reply);
    const rows = await transcript();
    expect(rows.map((r) => [r.role, r.content])).toEqual([
      ["assistant", "What do you sell?"],
      ["owner", "Handmade plush toys."],
      ["assistant", h.reply],
    ]);
    const call = h.calls[0] as StreamArgs;
    expect(call.maxOutputTokens).toBe(600);
    expect(Object.keys(call.tools)).toEqual(["ready_to_write"]);
    expect(call.instructions).toContain("How to wash a plush");
    const [run] = await db.select().from(runs).where(and(eq(runs.articleId, articleId), eq(runs.type, "interview")));
    expect(run).toMatchObject({ status: "succeeded", tokensUsed: 70 });
    expect(await db.select().from(runSteps).where(eq(runSteps.runId, run.id))).toHaveLength(1);
  });

  it("the opening turn takes a null message; ready_to_write marks the article", async () => {
    h.readyToWrite = true;
    const res = await post({ message: null });
    expect(res.status).toBe(200);
    await res.text();
    expect((await transcript()).map((r) => r.role)).toEqual(["assistant"]);
    const [a] = await db.select().from(articles).where(eq(articles.id, articleId));
    expect(a.readyToWriteAt).toBeInstanceOf(Date);
  });

  it("a tool-only ready_to_write reply stores the offer; the owner's next answer is accepted", async () => {
    await (await post({ message: null })).text();
    h.reply = "";
    h.readyToWrite = true;
    await (await post({ message: "We hand-wash everything." })).text();
    const inOrder = async () => (await transcript()).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    expect((await inOrder()).map((r) => [r.role, r.content]).at(-1)).toEqual(["assistant", "I have what I need. Write the article?"]);
    h.reply = "Thanks, noted.";
    h.readyToWrite = false;
    const res = await post({ message: "One more detail: cold water only." });
    expect(res.status).toBe(200);
    await res.text();
    expect((await inOrder()).map((r) => r.role)).toEqual(["assistant", "owner", "assistant", "owner", "assistant"]);
  });

  it("409 busy", async () => {
    await db.insert(runs).values({ siteId, articleId, type: "interview", mode: "paid", status: "running", tokenBudget: 1_000, startedAt: new Date() });
    const res = await post({ message: null });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "busy" });
    expect(h.calls).toHaveLength(0);
  });

  it("409 reply_pending while the owner's last message has no reply; a null retry answers it", async () => {
    await db.insert(interviewMessages).values({ articleId, role: "assistant", content: "Q?", createdAt: nextMessageAt(articleId) });
    await db.insert(interviewMessages).values({ articleId, role: "owner", content: "My answer", createdAt: nextMessageAt(articleId) });
    const pending = await post({ message: "again" });
    expect(pending.status).toBe(409);
    expect(await pending.json()).toEqual({ error: "reply_pending" });
    const retry = await post({ message: null });
    expect(retry.status).toBe(200);
    await retry.text();
    expect((await transcript()).map((r) => r.role)).toEqual(["assistant", "owner", "assistant"]);
    const call = h.calls[0] as StreamArgs;
    expect(call.messages.at(-1)!.content).toBe("<owner_answer>\nMy answer\n</owner_answer>");
  });

  it("rejects a cross-site request", async () => {
    expect((await post({ message: "hi" }, { origin: "https://evil.example" })).status).toBe(403);
    expect((await post({ message: "hi" }, { "content-type": "text/plain" })).status).toBe(415);
    expect(h.calls).toHaveLength(0);
    expect(await transcript()).toHaveLength(0);
  });

  it("401 signed out, 404 for another account's article, 403 unpaid", async () => {
    h.user = null;
    expect((await post({ message: null })).status).toBe(401);
    h.user = { id: "intruder", email: "beta@example.com", emailVerified: true };
    expect((await post({ message: null })).status).toBe(404);
    expect((await post({ message: null }, {}, "not-a-uuid")).status).toBe(404);
    h.user = { id: "acct", email: "nobody@example.com", emailVerified: true };
    expect((await post({ message: null })).status).toBe(403);
    expect(h.calls).toHaveLength(0);
  });

  it("400 on a bad body or a too-long message; 403 without a key", async () => {
    await db.insert(interviewMessages).values({ articleId, role: "assistant", content: "Q?" });
    expect((await post({ message: 42 })).status).toBe(400);
    expect((await post({ message: "   " })).status).toBe(400);
    const long = await post({ message: "x".repeat(4_001) });
    expect(long.status).toBe(400);
    expect(await long.json()).toEqual({ error: "too_long" });
    await db.delete(aiCredentials);
    const noKey = await post({ message: "hi" });
    expect(noKey.status).toBe(403);
    expect(await noKey.json()).toEqual({ error: "no_key" });
    expect(h.calls).toHaveLength(0);
    expect((await transcript()).map((r) => r.role)).toEqual(["assistant"]);
  });
});
