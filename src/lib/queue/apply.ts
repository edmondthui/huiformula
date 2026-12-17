/**
 * Applies and undoes approved change items on a WordPress or Shopify site through its connector. Runs only
 * inside the `change-item` task (one item per site at a time).
 *
 * Every write is preceded by a stale check: the live value is read through the connector and
 * compared (`normalizeValue`) with the value HUI expects there (`current_value` for apply,
 * `applied_value` for undo). A mismatch writes nothing.
 *
 * Errors: a transient `ConnectorError` (the platform's 5xx/429, timeout) is re-thrown so Trigger
 * retries. Before the write the apply claim is released first (nothing changed on the site, so
 * the owner may still reject); once the write was sent the claim is kept, so the item can't be
 * rejected while HUI's value may be live, and the retry (attempt > 1) reclaims it. A rejected login
 * fails the item with plain copy and marks the connection broken (no retry). Any other
 * `ConnectorError` fails the item with its (scrubbed) message; when the connector knows what a
 * failed write left on the site (`liveValue`), the message says what is live now.
 */
import { and, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { sanitizeError } from "@/lib/ai/providers";
import { shopifyWriteBlockedMessage } from "@/lib/billing/entitlement";
import { markConnectionError, secretsFor } from "@/lib/connectors/connections";
import {
  authFailedItemMessage,
  connectionAuthMessage,
  differentMessage,
  genericItemMessage,
  notConnectedItemMessage,
  undoDifferentMessage,
} from "@/lib/connectors/platform-copy";
import { ConnectorError, type Connector } from "@/lib/connectors/types";
import { normalizeValue } from "@/lib/connectors/values";
import type { Db } from "@/lib/db/client";
import { changeItems, sites } from "@/lib/db/schema";
import { APPLY_MODES, isApplyMode, type ApplyMode } from "./types";

export const UNDO_CHANGED_MESSAGE = "Changed since HUI applied it; not undone.";

const APPLY_ABANDONED_MESSAGE = "HUI couldn't finish making this change. Refresh to try again.";
const UNDO_ABANDONED_MESSAGE = "HUI couldn't finish the undo. Try Undo again later.";
/** Shown on an apply refused because its site is paused (over the plan's site limit); the item went back to pending. */
export const PAUSED_ITEM_MESSAGE = "Paused: this site is over your plan's site limit. Approve it again once your plan allows it.";
const MAX_ERROR = 500;
const MAX_LIVE_SHOWN = 200;

export type ApplyResult = "applied" | "stale" | "failed" | "skipped" | "paused";
export type UndoResult = "rolled_back" | "changed" | "failed" | "skipped";
type Item = typeof changeItems.$inferSelect;

export { secretsFor };

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const liveText = (v: string | null) => (v === null || v.trim() === "" ? "nothing set" : clip(v.replace(/\s+/g, " ").trim(), MAX_LIVE_SHOWN));

/** User-facing error copy: scrubbed of the password, one line, bounded. */
async function itemError(db: Db, siteId: string, mode: ApplyMode, message: string, live?: string | null): Promise<string> {
  const text = live === undefined ? message : `${message} Live on your site now: ${liveText(live)}`;
  const clean = sanitizeError(text, await secretsFor(db, siteId)).replace(/\s+/g, " ").trim();
  return clip(clean || genericItemMessage(mode), MAX_ERROR);
}

const same = (item: Item, a: string | null, b: string | null) => normalizeValue(item.type, a) === normalizeValue(item.type, b);

function canWrite(connector: Connector, item: Item): connector is Connector & { write: NonNullable<Connector["write"]> } {
  return (
    isApplyMode(item.mode) &&
    connector.platform === item.mode &&
    typeof connector.write === "function" &&
    connector.supports(item.type, item.target)
  );
}

/**
 * Applies one approved item (WordPress or Shopify). The claim (`applied_at` set while `status` is still
 * `approved`) makes a second concurrent call a no-op. `reclaim` lets a later attempt of the
 * same task take an item whose earlier attempt died mid-way (the task queue runs one item per
 * site at a time, so nothing else can hold the claim).
 *
 * A paused site (over the plan's site limit) gets no automatic writes: the claim requires the
 * site not to be paused, so a pause committed before the claim stops the apply. The item goes back
 * to `pending` with PAUSED_ITEM_MESSAGE (`"paused"`), nothing is read or written, and the owner can
 * approve it again once unpaused. A retry whose earlier attempt already sent the write (the claim
 * was kept) still finishes, since HUI's value may be live. Undo is not gated: it puts back the
 * owner's earlier value.
 *
 * A Shopify write needs the account's plan billed through Shopify (or a beta owner): without it
 * the item fails before anything is read from or sent to Shopify, with SHOPIFY_PLAN_NEEDED_MESSAGE,
 * or SHOPIFY_MOVE_PLAN_MESSAGE when the plan is billed by card (`shopifyWriteBlockedMessage`); the
 * owner refreshes it once the plan is billed through Shopify.
 */
export async function applyItem(
  db: Db,
  itemId: string,
  connector: Connector,
  now: () => Date = () => new Date(),
  opts: { reclaim?: boolean } = {},
): Promise<ApplyResult> {
  const claimedAt = now();
  const sitePaused = sql`exists (select 1 from ${sites} where ${sites.id} = ${changeItems.siteId} and ${sites.pausedAt} is not null)`;
  const siteNotPaused = sql`not ${sitePaused}`;
  const [item] = await db
    .update(changeItems)
    .set({ appliedAt: claimedAt, updatedAt: claimedAt })
    .where(
      and(
        eq(changeItems.id, itemId),
        eq(changeItems.status, "approved"),
        inArray(changeItems.mode, [...APPLY_MODES]),
        // Unclaimed: only while the site is not paused. A reclaim of a claim kept after the write
        // was sent finishes regardless (the write may have landed).
        opts.reclaim ? or(isNotNull(changeItems.appliedAt), siteNotPaused) : and(isNull(changeItems.appliedAt), siteNotPaused),
      ),
    )
    .returning();
  if (!item) {
    const refused = await db
      .update(changeItems)
      .set({ status: "pending", approvedBy: null, approvedAt: null, error: PAUSED_ITEM_MESSAGE, updatedAt: now() })
      .where(
        and(
          eq(changeItems.id, itemId),
          eq(changeItems.status, "approved"),
          inArray(changeItems.mode, [...APPLY_MODES]),
          isNull(changeItems.appliedAt),
          sitePaused,
        ),
      )
      .returning({ id: changeItems.id });
    return refused.length > 0 ? "paused" : "skipped";
  }

  /**
   * Only while the item is still ours: approved and claimed by this call (`applied_at` is this
   * call's `claimedAt`). A reclaim by a later attempt stamps a new `claimedAt`, so a stale attempt
   * can't overwrite it; the task queue also runs one item per site at a time.
   */
  const ours = and(eq(changeItems.id, itemId), eq(changeItems.status, "approved"), eq(changeItems.appliedAt, claimedAt));
  // The claim above only matches APPLY_MODES rows.
  const mode = item.mode as ApplyMode;
  /** Final state for a claimed item. */
  const finish = async (set: Partial<typeof changeItems.$inferInsert>) => {
    await db
      .update(changeItems)
      .set({ ...set, updatedAt: now() })
      .where(ours);
  };
  const fail = async (message: string, live?: string | null, extra: Partial<typeof changeItems.$inferInsert> = {}) => {
    await finish({ status: "failed", appliedAt: null, error: await itemError(db, item.siteId, mode, message, live), ...extra });
    return "failed" as const;
  };

  if (!canWrite(connector, item)) return fail(notConnectedItemMessage(mode));
  if (connector.platform === "shopify") {
    const blocked = await shopifyWriteBlockedMessage(db, item.siteId);
    if (blocked) return fail(blocked);
  }

  let before: string | null | undefined;
  let writeSent = false;
  try {
    const read = await connector.read(item.type, item.target);
    if (!read.ok) {
      if (read.transient) throw new ConnectorError(read.reason, { transient: true });
      return await fail(read.reason);
    }
    before = read.value;
    if (!same(item, before, item.currentValue)) {
      if (same(item, before, item.proposedValue)) {
        // Already live: an earlier attempt's write landed but its read-back never came back.
        // preChangeValue was stored before that write; it normalises like currentValue either way.
        await finish({
          status: "applied",
          appliedAt: claimedAt,
          preChangeValue: item.preChangeValue ?? item.currentValue,
          appliedValue: before,
          error: null,
        });
        return "applied";
      }
      // Changed on the site since HUI proposed it: write nothing.
      await finish({ status: "stale", appliedAt: null });
      return "stale";
    }

    // Recorded before writing, so the value from before is never lost (retry, give-up, refresh).
    await db.update(changeItems).set({ preChangeValue: before }).where(ours);
    writeSent = true;
    const written = await connector.write(item.type, item.target, item.proposedValue);
    const after = await connector.read(item.type, item.target);
    if (!after.ok) {
      if (after.transient) throw new ConnectorError(after.reason, { transient: true });
      return await fail(after.reason, undefined, { preChangeValue: before });
    }
    if (!same(item, after.value, item.proposedValue)) {
      return await fail(differentMessage(mode), after.value, { preChangeValue: before });
    }
    await finish({
      status: "applied",
      appliedAt: claimedAt,
      preChangeValue: before,
      appliedValue: after.value,
      error: written?.note ?? null,
    });
    return "applied";
  } catch (err) {
    if (err instanceof ConnectorError && !err.transient) {
      if (err.authFailed) {
        await markConnectionError(db, item.siteId, connectionAuthMessage(mode));
        // A failed put-back can be an auth failure too: what it left live is still shown.
        return fail(authFailedItemMessage(mode), err.liveValue);
      }
      const extra = before !== undefined ? { preChangeValue: before } : {};
      return fail(err.message, err.liveValue, extra);
    }
    // Transient or unexpected. Before the write nothing changed: release the claim so the retry
    // (or a rejection) can take it. After it, keep the claim; the retry reclaims (attempt > 1).
    if (!writeSent) {
      await db.update(changeItems).set({ appliedAt: null, updatedAt: now() }).where(ours);
    }
    throw err;
  }
}

/**
 * Undoes one applied item: when the live value is still what HUI applied, writes the
 * stored pre-change value back (null clears the field) → `rolled_back`. Anything else leaves
 * it `applied` with an error the owner can read.
 */
export async function undoItem(
  db: Db,
  itemId: string,
  connector: Connector,
  now: () => Date = () => new Date(),
): Promise<UndoResult> {
  const [item] = await db
    .select()
    .from(changeItems)
    .where(
      and(
        eq(changeItems.id, itemId),
        eq(changeItems.status, "applied"),
        inArray(changeItems.mode, [...APPLY_MODES]),
        sql`${changeItems.appliedAt} is not null`,
      ),
    );
  if (!item) return "skipped";
  // The select above only matches APPLY_MODES rows.
  const mode = item.mode as ApplyMode;

  const whileApplied = and(eq(changeItems.id, itemId), eq(changeItems.status, "applied"));
  const keep = async (result: "changed" | "failed", message: string, live?: string | null) => {
    await db
      .update(changeItems)
      .set({ error: await itemError(db, item.siteId, mode, message, live), updatedAt: now() })
      .where(whileApplied);
    return result;
  };
  const rolledBack = async (note: string | null) => {
    const at = now();
    await db.update(changeItems).set({ status: "rolled_back", rolledBackAt: at, error: note, updatedAt: at }).where(whileApplied);
    return "rolled_back" as const;
  };

  if (!canWrite(connector, item)) return keep("failed", notConnectedItemMessage(mode));

  try {
    const read = await connector.read(item.type, item.target);
    if (!read.ok) {
      if (read.transient) throw new ConnectorError(read.reason, { transient: true });
      return await keep("failed", read.reason);
    }
    if (!same(item, read.value, item.appliedValue)) {
      // Already back (an earlier attempt's write landed): nothing to write.
      if (same(item, read.value, item.preChangeValue)) return await rolledBack(null);
      return await keep("changed", UNDO_CHANGED_MESSAGE);
    }
    const written = await connector.write(item.type, item.target, item.preChangeValue);
    const after = await connector.read(item.type, item.target);
    if (!after.ok) {
      if (after.transient) throw new ConnectorError(after.reason, { transient: true });
      return await keep("failed", after.reason);
    }
    if (!same(item, after.value, item.preChangeValue)) return await keep("failed", undoDifferentMessage(mode), after.value);
    return await rolledBack(written?.note ?? null);
  } catch (err) {
    if (err instanceof ConnectorError && !err.transient) {
      if (err.authFailed) {
        await markConnectionError(db, item.siteId, connectionAuthMessage(mode));
        return keep("failed", authFailedItemMessage(mode), err.liveValue);
      }
      return keep("failed", err.message, err.liveValue);
    }
    throw err;
  }
}

/**
 * The task gave up (retries exhausted, aborted or crashed): never leave an item looking like
 * HUI is still working on it. An unfinished apply becomes `failed` (Refresh re-reads the live
 * value, whatever happened); an unfinished undo stays `applied` with a note.
 */
export async function abandonChangeItem(
  db: Db,
  itemId: string,
  action: "apply" | "undo",
  now: () => Date = () => new Date(),
): Promise<void> {
  if (action === "apply") {
    await db
      .update(changeItems)
      .set({ status: "failed", appliedAt: null, error: APPLY_ABANDONED_MESSAGE, updatedAt: now() })
      .where(and(eq(changeItems.id, itemId), eq(changeItems.status, "approved"), inArray(changeItems.mode, [...APPLY_MODES])));
    return;
  }
  await db
    .update(changeItems)
    .set({ error: UNDO_ABANDONED_MESSAGE, updatedAt: now() })
    .where(and(eq(changeItems.id, itemId), eq(changeItems.status, "applied"), inArray(changeItems.mode, [...APPLY_MODES])));
}
