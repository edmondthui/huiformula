import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Connector } from "@/lib/connectors/types";
import type { Db } from "@/lib/db/client";
import { articleTopics, articles, sites, user } from "@/lib/db/schema";
import { createTestDb } from "../../helpers/db";

const h = vi.hoisted(() => ({
  db: null as unknown as Db,
  connector: null as unknown as Connector,
  trigger: vi.fn(),
  Abort: class AbortTaskRunError extends Error {},
}));
vi.mock("@trigger.dev/sdk", () => ({
  task: (cfg: unknown) => cfg,
  AbortTaskRunError: h.Abort,
  idempotencyKeys: { create: async (key: string) => `idem:${key}` },
  tasks: { trigger: h.trigger },
}));
vi.mock("@/lib/db/client", () => ({
  get db() {
    return h.db;
  },
}));
vi.mock("@/lib/connectors/registry", () => ({ connectorForSite: async () => h.connector }));

import { PUBLISH_COPY } from "@/lib/articles/copy";
import { enqueuePublishArticle } from "@/lib/articles/enqueue";
import { capabilitiesFor, wordpressConnector } from "@/lib/connectors/wordpress";
import { publishArticleTask } from "@/trigger/publish-article";
import { fakeWordPress, type FakeWordPress } from "../../helpers/fake-wp";

type Cfg = {
  id: string;
  queue: { name: string; concurrencyLimit: number };
  retry: { maxAttempts: number };
  run: (p: unknown) => Promise<unknown>;
  onFailure: (a: { payload: unknown }) => Promise<void>;
};
const cfg = publishArticleTask as unknown as Cfg;
let siteId: string;
let wp: FakeWordPress;

async function addArticle(status: "ready" | "publishing" | "published", extra: Partial<typeof articles.$inferInsert> = {}) {
  const [t] = await h.db
    .insert(articleTopics)
    .values({ siteId, title: "T", targetQuery: "q", queryKey: `q${Math.random()}`, intent: "informational", source: "manual", status: "accepted" })
    .returning();
  const [a] = await h.db
    .insert(articles)
    .values({ siteId, topicId: t.id, status, title: "Wash a plush", metaDescription: "How to wash.", slug: "wash", html: "<p>Body</p>", ...extra })
    .returning();
  return a.id;
}
const article = async (id: string) => (await h.db.select().from(articles).where(eq(articles.id, id)))[0];

beforeEach(async () => {
  h.db = await createTestDb();
  h.trigger.mockReset();
  wp = fakeWordPress();
  const status = { pluginVersion: "1.1.0", seoPlugin: "yoast" as const, canManageOptions: true };
  h.connector = wordpressConnector({ wpUrl: wp.origin, wpUser: wp.user, password: wp.password, ...status, capabilities: capabilitiesFor(status) }, wp.fetch);
  await h.db.insert(user).values({ id: "acct", name: "Owner", email: "owner@shop.example", emailVerified: true });
  const [s] = await h.db.insert(sites).values({ accountId: "acct", url: "https://shop.example/", domain: "shop.example" }).returning();
  siteId = s.id;
});

describe("publish-article task", () => {
  it("has its id, queue and retries", () => {
    expect(cfg).toMatchObject({ id: "publish-article", queue: { name: "publish-article", concurrencyLimit: 1 } });
    expect(cfg.retry.maxAttempts).toBe(3);
  });

  it("publishes, unpublishes and retries the meta description", async () => {
    const id = await addArticle("publishing");
    expect(await cfg.run({ articleId: id, action: "publish" })).toEqual({ result: "published" });
    const postId = (await article(id)).wpPostId!;
    expect(wp.state.posts.get(postId)!.status).toBe("draft");

    expect(await cfg.run({ articleId: id, action: "retry_meta" })).toEqual({ result: "published" });
    expect(await cfg.run({ articleId: id, action: "unpublish" })).toEqual({ result: "unpublished" });
    expect(wp.state.posts.get(postId)!.status).toBe("trash");
    expect((await article(id)).status).toBe("ready");
  });

  it("throws a transient WordPress failure so Trigger retries it", async () => {
    wp.setIntercept((call) => (call.method === "POST" ? wp.wpError(503, "down", "Down") : undefined));
    const id = await addArticle("publishing");
    await expect(cfg.run({ articleId: id, action: "publish" })).rejects.toMatchObject({ transient: true });
  });

  it("aborts an invalid payload or a missing article", async () => {
    await expect(cfg.run({ articleId: "nope", action: "publish" })).rejects.toBeInstanceOf(h.Abort);
    await expect(cfg.run({ articleId: "00000000-0000-4000-8000-000000000000", action: "delete" })).rejects.toBeInstanceOf(h.Abort);
    await expect(cfg.run({ articleId: "00000000-0000-4000-8000-000000000000", action: "publish" })).rejects.toBeInstanceOf(h.Abort);
  });

  it("onFailure gives a publish back to the owner and keeps an unpublish published", async () => {
    const publishing = await addArticle("publishing");
    await cfg.onFailure({ payload: { articleId: publishing, action: "publish" } });
    expect(await article(publishing)).toMatchObject({ status: "ready", error: PUBLISH_COPY.failed });

    const published = await addArticle("published", { wpPostId: 9 });
    await cfg.onFailure({ payload: { articleId: published, action: "unpublish" } });
    expect(await article(published)).toMatchObject({ status: "published", error: PUBLISH_COPY.unpublishFailed });
  });

  it("enqueuePublishArticle uses a global key, a one-hour TTL and one run per site at a time", async () => {
    await enqueuePublishArticle(siteId, "a1", "unpublish", "publish-article:a1:unpublish:5");
    expect(h.trigger).toHaveBeenCalledWith(
      "publish-article",
      { articleId: "a1", action: "unpublish" },
      { idempotencyKey: "idem:publish-article:a1:unpublish:5", idempotencyKeyTTL: "1h", concurrencyKey: siteId },
    );
  });
});
