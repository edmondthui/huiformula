"use server";

import { and, eq } from "drizzle-orm";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { getSessionUser } from "@/lib/auth/auth";
import { getSiteEntitlement, hasPaidAccess } from "@/lib/billing/entitlement";
import { connectionPlatform, markConnectionError } from "@/lib/connectors/connections";
import { connectorForSite } from "@/lib/connectors/registry";
import { ConnectorError, type Connector } from "@/lib/connectors/types";
import { connectionAuthMessage, writePlatformOf } from "@/lib/connectors/platform-copy";
import { db } from "@/lib/db/client";
import { changeItems } from "@/lib/db/schema";
import { getOwnedSite } from "@/lib/dashboard/owned-site";
import { latestSourceRun, proposedRecently } from "@/lib/dashboard/queue";
import { enqueueChangeItem, enqueueProposalsNow } from "@/lib/queue/enqueue";
import {
  approveItem,
  approvePendingOfType,
  markDone,
  refreshItem,
  rejectItem,
  requestUndo,
  checkEditedValue,
  editMatchesCurrent,
  unapproveItem,
} from "@/lib/queue/items";
import { CHANGE_STATUSES, CHANGE_TYPES, isApplyMode, type ChangeType } from "@/lib/queue/types";

/** The queue's filters, kept across the redirect. Untrusted: unknown values are dropped. */
export interface QueueFilters {
  type?: string;
  status?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_EDIT_CHARS = 50_000;

function back(siteId: string, filters: QueueFilters | undefined, q: string, extra: Record<string, string> = {}): never {
  const params = new URLSearchParams();
  const type = filters?.type;
  const status = filters?.status;
  if (typeof type === "string" && (CHANGE_TYPES as readonly string[]).includes(type)) params.set("type", type);
  if (typeof status === "string" && (CHANGE_STATUSES as readonly string[]).includes(status)) params.set("status", status);
  params.set("q", q);
  for (const [k, v] of Object.entries(extra)) params.set(k, v);
  redirect(`/sites/${siteId}/queue?${params.toString()}`);
}

/**
 * Session, owner and paid-access re-check for every action. Non-owner: 404. Owner without paid
 * access: back to the (locked) tab. Paused site (over the plan's site limit): actions that make HUI
 * work on the site (approve/apply, refresh, propose) go back with `q=paused`; reject and mark done
 * stay open (`allowPaused`). Undo uses `requireOwner` (no paid check).
 */
async function requirePaidOwner(siteId: string, allowPaused = false): Promise<{ userId: string }> {
  const user = await getSessionUser(await headers());
  if (!user) redirect(`/sign-in?next=${encodeURIComponent(`/sites/${siteId}/queue`)}`);
  const site = await getOwnedSite(db, siteId, user.id);
  if (!site) notFound();
  if (!hasPaidAccess(await getSiteEntitlement(db, user, siteId))) redirect(`/sites/${siteId}/queue`);
  if (site.pausedAt && !allowPaused) redirect(`/sites/${siteId}/queue?q=paused`);
  return { userId: user.id };
}

/**
 * Session and owner only, allowed while paused: Undo puts back the owner's earlier value, so it
 * needs no paid plan (a store whose Shopify plan lapsed can still take HUI's change back).
 */
async function requireOwner(siteId: string): Promise<void> {
  const user = await getSessionUser(await headers());
  if (!user) redirect(`/sign-in?next=${encodeURIComponent(`/sites/${siteId}/queue`)}`);
  if (!(await getOwnedSite(db, siteId, user.id))) notFound();
}

/** The item, when it belongs to this (already owner-checked) site; else 404. */
async function requireItem(siteId: string, itemId: unknown) {
  if (typeof itemId !== "string" || !UUID.test(itemId)) notFound();
  const [item] = await db
    .select({ id: changeItems.id, mode: changeItems.mode, type: changeItems.type, currentValue: changeItems.currentValue, status: changeItems.status })
    .from(changeItems)
    .where(and(eq(changeItems.id, itemId), eq(changeItems.siteId, siteId)));
  if (!item) notFound();
  return item;
}

/** Hands a WordPress item to the change-item task. False (logged by name only) when the hand-off fails. */
async function handOff(itemId: string, action: "apply" | "undo"): Promise<boolean> {
  try {
    await enqueueChangeItem(itemId, action, db);
    return true;
  } catch (err) {
    console.error("change item hand-off failed:", err instanceof Error ? err.name : "unknown error");
    return false;
  }
}

/** A `seen` value from the page: an item's `updatedAt` in ms. Untrusted. */
const isSeen = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0 && v < 8.64e15;
const MAX_BULK = 5_000;

/**
 * Approves one item as the owner saw it. `seen` is the item's `updatedAt` (ms) from the rendered
 * page; when the item changed since (a proposal run rewrote the value, a refresh), nothing is
 * approved and the owner is asked to look again (`q=changed`).
 */
export async function approve(siteId: string, itemId: string, seen: number, editedValue?: string, filters?: QueueFilters): Promise<void> {
  const { userId } = await requirePaidOwner(siteId);
  const item = await requireItem(siteId, itemId);
  if (!isSeen(seen)) back(siteId, filters, "changed");
  if (editedValue !== undefined && editedValue !== null) {
    if (typeof editedValue !== "string") back(siteId, filters, "invalid");
    if (editedValue.length > MAX_EDIT_CHARS) back(siteId, filters, "too_long");
    const check = checkEditedValue(item.type, editedValue);
    if (!check.ok) back(siteId, filters, check.reason);
    // An edit that puts back what is already live changes nothing: refuse it.
    if (editMatchesCurrent(item.type, check.value, item.currentValue)) back(siteId, filters, "unchanged");
  }
  const edited = typeof editedValue === "string" ? editedValue : undefined;
  if (!(await approveItem(db, item.id, userId, edited, seen))) {
    // Still waiting for the owner, so it was the value that moved, not the state.
    const [now] = await db.select({ status: changeItems.status }).from(changeItems).where(eq(changeItems.id, item.id));
    back(siteId, filters, now?.status === "pending" ? "changed" : "not_allowed");
  }
  if (!isApplyMode(item.mode)) back(siteId, filters, "approved");
  if (await handOff(item.id, "apply")) back(siteId, filters, "applying");
  // Nothing will apply it: put it back so the owner can approve it again.
  await unapproveItem(db, item.id);
  back(siteId, filters, "not_started");
}

export async function reject(siteId: string, itemId: string, filters?: QueueFilters): Promise<void> {
  await requirePaidOwner(siteId, true);
  const item = await requireItem(siteId, itemId);
  back(siteId, filters, (await rejectItem(db, item.id)) ? "rejected" : "not_allowed");
}

/**
 * Approves the pending items of one type that the page listed (not the types approved one at a
 * time). `seen` is that list: each item's id and `updatedAt` (ms). Items that changed since, or
 * that a proposal run added after the page was rendered, stay pending.
 */
export async function bulkApproveType(siteId: string, type: ChangeType, seen: { id: string; at: number }[], filters?: QueueFilters): Promise<void> {
  const { userId } = await requirePaidOwner(siteId);
  if (typeof type !== "string" || !(CHANGE_TYPES as readonly string[]).includes(type)) back(siteId, filters, "invalid");
  if (!Array.isArray(seen) || seen.length > MAX_BULK) back(siteId, filters, "invalid");
  const list: { id: string; at: number }[] = [];
  for (const s of seen as unknown[]) {
    const { id, at } = (s && typeof s === "object" ? s : {}) as { id?: unknown; at?: unknown };
    if (typeof id !== "string" || !UUID.test(id) || !isSeen(at)) back(siteId, filters, "invalid");
    list.push({ id, at });
  }
  const approved = await approvePendingOfType(db, siteId, type, userId, list);
  let notStarted = 0;
  for (const item of approved) {
    if (!isApplyMode(item.mode)) continue;
    if (!(await handOff(item.id, "apply"))) {
      await unapproveItem(db, item.id);
      notStarted++;
    }
  }
  const changed = new Set(list.map((s) => s.id)).size - approved.length;
  const extra: Record<string, string> = changed > 0 ? { changed: String(changed) } : {};
  if (notStarted > 0) back(siteId, filters, "not_started", { n: String(approved.length - notStarted), ...extra });
  back(siteId, filters, "bulk_approved", { n: String(approved.length), ...extra });
}

export async function markItemDone(siteId: string, itemId: string, filters?: QueueFilters): Promise<void> {
  const { userId } = await requirePaidOwner(siteId, true);
  const item = await requireItem(siteId, itemId);
  back(siteId, filters, (await markDone(db, item.id, userId)) ? "done" : "not_allowed");
}

/** Re-reads a stale or failed item's live value and puts it back in the queue. */
export async function refresh(siteId: string, itemId: string, filters?: QueueFilters): Promise<void> {
  await requirePaidOwner(siteId);
  const item = await requireItem(siteId, itemId);
  let result: Awaited<ReturnType<typeof refreshItem>>;
  let connector: Connector | undefined;
  try {
    connector = await connectorForSite(db, siteId);
    result = await refreshItem(db, item.id, connector);
  } catch (err) {
    if (err instanceof ConnectorError && err.authFailed) {
      // No connector built: the connection row says which platform's copy to use.
      const platform = connector ? writePlatformOf(connector) : await connectionPlatform(db, siteId);
      await markConnectionError(db, siteId, connectionAuthMessage(platform));
    } else {
      console.error("refresh failed:", err instanceof Error ? err.name : "unknown error");
    }
    back(siteId, filters, "unreadable");
  }
  // "live": the proposal turned out to be on the site already (it is marked applied, Undo works).
  back(siteId, filters, result === "pending" ? "refreshed" : result === "applied" ? "live" : "not_allowed");
}

export async function undo(siteId: string, itemId: string, filters?: QueueFilters): Promise<void> {
  await requireOwner(siteId);
  const item = await requireItem(siteId, itemId);
  if (!(await requestUndo(db, item.id))) back(siteId, filters, "not_allowed");
  back(siteId, filters, (await handOff(item.id, "undo")) ? "undoing" : "not_started");
}

/**
 * "Propose fixes now" (Ruling P3): a proposal run on the latest succeeded daily run or audit, at
 * most once an hour per site. The page showed the token estimate before this was submitted.
 */
export async function proposeNow(siteId: string): Promise<void> {
  await requirePaidOwner(siteId);
  if (await proposedRecently(db, siteId, new Date())) back(siteId, undefined, "propose_recent");
  const run = await latestSourceRun(db, siteId);
  if (!run) back(siteId, undefined, "propose_no_run");
  let started = true;
  try {
    await enqueueProposalsNow(siteId, run.id);
  } catch (err) {
    started = false;
    console.error("propose now hand-off failed:", err instanceof Error ? err.name : "unknown error");
  }
  back(siteId, undefined, started ? "proposing" : "propose_not_started");
}
