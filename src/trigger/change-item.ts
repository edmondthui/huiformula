import { AbortTaskRunError, task } from "@trigger.dev/sdk";
import { eq } from "drizzle-orm";
import { isRetryableError } from "@/lib/audit/pipeline";
import { connectorForSite } from "@/lib/connectors/registry";
import { ConnectorError } from "@/lib/connectors/types";
import { db } from "@/lib/db/client";
import { changeItems } from "@/lib/db/schema";
import { abandonChangeItem, applyItem, undoItem } from "@/lib/queue/apply";

const MAX_ATTEMPTS = 3;

export interface ChangeItemPayload {
  itemId: string;
  action: "apply" | "undo";
}

const validPayload = (p: unknown): p is ChangeItemPayload =>
  typeof p === "object" &&
  p !== null &&
  typeof (p as ChangeItemPayload).itemId === "string" &&
  ((p as ChangeItemPayload).action === "apply" || (p as ChangeItemPayload).action === "undo");

/**
 * Applies or undoes one approved change item on the site's WordPress. An apply on a paused site
 * (over the plan's site limit) is refused by applyItem: the item goes back to pending, nothing is
 * written, no retry. An undo still runs on a paused site (it restores the owner's earlier value). Triggered with
 * `concurrencyKey: siteId`, so each site gets its own copy of the queue and one write at a time.
 */
export const changeItem = task({
  id: "change-item",
  machine: "small-1x",
  maxDuration: 300,
  queue: { name: "change-item", concurrencyLimit: 1 },
  retry: { maxAttempts: MAX_ATTEMPTS, factor: 2, minTimeoutInMs: 2_000, maxTimeoutInMs: 30_000, randomize: true },
  // Retries exhausted, aborted or crashed: never leave the item looking like HUI is still on it.
  onFailure: async ({ payload }: { payload: ChangeItemPayload }) => {
    if (!validPayload(payload)) return;
    await abandonChangeItem(db, payload.itemId, payload.action);
  },
  run: async (payload: ChangeItemPayload, { ctx }) => {
    if (!validPayload(payload)) throw new AbortTaskRunError("invalid payload");
    const [item] = await db.select({ siteId: changeItems.siteId }).from(changeItems).where(eq(changeItems.id, payload.itemId));
    if (!item) throw new AbortTaskRunError("change item not found");
    try {
      const connector = await connectorForSite(db, item.siteId);
      const result =
        payload.action === "apply"
          ? await applyItem(db, payload.itemId, connector, () => new Date(), { reclaim: ctx.attempt.number > 1 })
          : await undoItem(db, payload.itemId, connector);
      return { result };
    } catch (err) {
      // Only a transient WordPress failure (or a network/database blip) is worth another attempt.
      if (err instanceof ConnectorError ? err.transient : isRetryableError(err)) throw err;
      throw new AbortTaskRunError(err instanceof Error ? err.name : "change item failed");
    }
  },
});
