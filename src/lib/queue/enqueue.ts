import { idempotencyKeys, tasks } from "@trigger.dev/sdk";
import { eq } from "drizzle-orm";
import { db as defaultDb, type Db } from "@/lib/db/client";
import { changeItems } from "@/lib/db/schema";
import type { changeItem } from "@/trigger/change-item";

export const changeItemKeyName = (itemId: string, action: "apply" | "undo", updatedAt: Date) =>
  `change:${itemId}:${action}:${updatedAt.getTime()}`;

/**
 * Hands one item to the `change-item` task. The global idempotency key includes the item's
 * `updatedAt`, so a double submit of the same approval (or undo request) runs once, while a
 * later undo or a re-approval after Refresh gets a run of its own. `concurrencyKey` = site:
 * one write at a time per site. Throws when the item is gone or the hand-off fails.
 */
export async function enqueueChangeItem(itemId: string, action: "apply" | "undo", database: Db = defaultDb): Promise<void> {
  const [item] = await database
    .select({ siteId: changeItems.siteId, updatedAt: changeItems.updatedAt })
    .from(changeItems)
    .where(eq(changeItems.id, itemId));
  if (!item) throw new Error("change item not found");
  const idempotencyKey = await idempotencyKeys.create(changeItemKeyName(itemId, action, item.updatedAt), { scope: "global" });
  await tasks.trigger<typeof changeItem>("change-item", { itemId, action }, { idempotencyKey, concurrencyKey: item.siteId });
}
