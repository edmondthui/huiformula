import { and, eq, inArray } from "drizzle-orm";
import type { CrawlResult } from "@/lib/crawl/crawler";
import type { PageSnapshot } from "@/lib/crawl/types";
import type { Db } from "@/lib/db/client";
import { pageState } from "@/lib/db/schema";
import type { PageChange } from "./diff";

export async function loadPageState(
  db: Db,
  siteId: string,
): Promise<Map<string, { etag: string | null; lastModified: string | null; snapshot: PageSnapshot }>> {
  const rows = await db.select().from(pageState).where(eq(pageState.siteId, siteId));
  return new Map(
    rows.map((r) => [r.url, { etag: r.etag, lastModified: r.lastModified, snapshot: r.snapshot }]),
  );
}

/** Upserts today's pages and drops removed ones. Does not write page_changes rows. */
export async function savePageState(
  tx: Db,
  siteId: string,
  crawl: CrawlResult,
  changes: PageChange[],
  now: Date,
): Promise<void> {
  const removed = new Set(changes.filter((c) => c.kind === "removed_page").map((c) => c.url));
  const reused = crawl.pages.filter((p) => crawl.reused.has(p.url) && !removed.has(p.url));
  const fetched = crawl.pages.filter((p) => !crawl.reused.has(p.url) && !removed.has(p.url));

  if (removed.size > 0) {
    await tx.delete(pageState).where(and(eq(pageState.siteId, siteId), inArray(pageState.url, [...removed])));
  }
  if (reused.length > 0) {
    await tx
      .update(pageState)
      .set({ lastSeenAt: now })
      .where(and(eq(pageState.siteId, siteId), inArray(pageState.url, reused.map((p) => p.url))));
  }
  for (const p of fetched) {
    const v = crawl.validators.get(p.url);
    const fields = {
      snapshot: p,
      etag: v?.etag ?? null,
      lastModified: v?.lastModified ?? null,
      contentHash: p.contentHash,
      lastStatus: p.status,
      lastSeenAt: now,
    };
    await tx
      .insert(pageState)
      .values({ siteId, url: p.url, firstSeenAt: now, ...fields })
      .onConflictDoUpdate({ target: [pageState.siteId, pageState.url], set: fields });
  }
}
