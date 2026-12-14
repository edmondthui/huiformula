/**
 * Change items: the review queue's state machine. Every transition is one conditional UPDATE
 * (`… where status = <from>`), so a double click, a race or a forged request can never move an
 * item along an edge that isn't listed here; an illegal transition returns `false`.
 *
 *   pending  → approved      approveItem / bulkApprove (owner), markDone (manual, readable types)
 *   pending  → applied       markDone (manual, types HUI can't read from the page)
 *   pending  → rejected      rejectItem
 *   approved → rejected      rejectItem, until the apply task has claimed it
 *   approved → applied       markDone (manual, unreadable types); applyItem (WordPress, apply.ts)
 *   approved → stale|failed  applyItem
 *   stale|failed → pending   refreshItem (re-reads the live value first)
 *   stale|failed → rejected  rejectItem (owner dismisses it)
 *   applied  → rolled_back   undoItem (apply.ts), after requestUndo
 */
import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { NOT_READABLE_FROM_HTML } from "@/lib/connectors/html-fields";
import {
  sanitizeJsonLd,
  sanitizeLlmsTxt,
  sanitizePlainText,
  sanitizeRobotsTxt,
  sanitizeSectionHtml,
  sanitizeSlug,
} from "@/lib/connectors/sanitize";
import type { Connector } from "@/lib/connectors/types";
import { normalizeValue } from "@/lib/connectors/values";
import { TEXT_LIMIT } from "@/lib/connectors/wordpress";
import type { Db } from "@/lib/db/client";
import { changeItems } from "@/lib/db/schema";
import { NEVER_AUTO, targetKey, type ChangeStatus, type ChangeTarget, type ChangeType } from "./types";

export interface ProposalDraft {
  siteId: string;
  type: ChangeType;
  target: ChangeTarget;
  /** As read through the connector; null means "read fine, nothing set". */
  currentValue: string | null;
  /** Already passed the type's sanitizer (the proposer's job). */
  proposedValue: string;
  reason: string;
  findingCode?: string | null;
  sourceRunId?: string | null;
  mode: "wordpress" | "manual";
}

export type UpsertResult = { id: string } | { skipped: "same_as_current" | "rejected_before" | "undone_before" | "in_flight" };

/**
 * Stores a proposal. Skips it when it would change nothing, when the owner already rejected
 * this exact value for this target or undid it after it went live (so an undo sticks and auto
 * mode can't put it back), or while an approved item for the target is waiting to be applied.
 * Otherwise the one pending row per site+target+type is inserted or superseded.
 */
export async function upsertProposal(db: Db, draft: ProposalDraft): Promise<UpsertResult> {
  const { type } = draft;
  const proposed = normalizeValue(type, draft.proposedValue);
  if (proposed === normalizeValue(type, draft.currentValue)) return { skipped: "same_as_current" };
  const key = targetKey(draft.target, type);
  const sameTarget = and(eq(changeItems.siteId, draft.siteId), eq(changeItems.targetKey, key), eq(changeItems.type, type));

  const blockers = await db
    .select({ status: changeItems.status, proposedValue: changeItems.proposedValue })
    .from(changeItems)
    .where(and(sameTarget, inArray(changeItems.status, ["rejected", "approved", "rolled_back"])));
  if (blockers.some((b) => b.status === "approved")) return { skipped: "in_flight" };
  const sameValue = blockers.filter((b) => normalizeValue(type, b.proposedValue) === proposed);
  if (sameValue.some((b) => b.status === "rejected")) return { skipped: "rejected_before" };
  if (sameValue.some((b) => b.status === "rolled_back")) return { skipped: "undone_before" };

  const values = {
    target: draft.target,
    currentValue: draft.currentValue,
    proposedValue: draft.proposedValue,
    reason: draft.reason,
    findingCode: draft.findingCode ?? null,
    sourceRunId: draft.sourceRunId ?? null,
    mode: draft.mode,
    updatedAt: new Date(),
  };
  const [row] = await db
    .insert(changeItems)
    .values({ siteId: draft.siteId, type, targetKey: key, status: "pending", ...values })
    .onConflictDoUpdate({
      target: [changeItems.siteId, changeItems.targetKey, changeItems.type],
      targetWhere: sql`${changeItems.status} = 'pending'`,
      set: values,
    })
    .returning({ id: changeItems.id });
  return { id: row.id };
}

// ------------------------------------------------------------------ settled targets (AI proposer)

/**
 * Statuses that settle a target+type for the AI proposer: the owner is still deciding (pending),
 * decided (approved, rejected), or HUI changed it (applied, rolled back). Only `failed` and
 * `stale` items leave the target open for a new AI proposal.
 */
export const SETTLED_STATUSES: ChangeStatus[] = ["pending", "approved", "applied", "rejected", "rolled_back"];

const trimSlash = (u: string) => u.replace(/\/+$/, "");
const baseKey = (t: ChangeTarget) => `${t.objectType ?? "url"}:${t.objectId ?? trimSlash(t.url)}`;

/**
 * Which target+type pairs of a site already have an item the AI proposer must not write again
 * (a reworded title for a rejected one, a fresh rewrite of an applied section). Matched two
 * ways: by page address (works before a target is resolved, so the token estimate can use it)
 * and by the stored target key (exact, after resolving).
 */
export interface SettledTargets {
  /** By page address. `part`: the image src, the redirect's old path or the link's destination. */
  url(type: ChangeType, url: string, part?: string): boolean;
  /** By resolved target (the item's own key). */
  target(type: ChangeType, target: ChangeTarget): boolean;
  /** Any item of this type on the target's page, whatever section, image or phrase. */
  page(type: ChangeType, target: ChangeTarget): boolean;
  /** Any item of this type on the site. */
  any(type: ChangeType): boolean;
}

export const NOTHING_SETTLED: SettledTargets = { url: () => false, target: () => false, page: () => false, any: () => false };

/** Settled by their part alone: a link by where it points, a redirect by its old path. */
const NO_PAGE: ChangeType[] = ["internal_link", "redirect"];

function partOf(type: ChangeType, t: ChangeTarget): string {
  if (type === "image_alt") return t.imageSrc ?? "";
  if (type === "redirect") return trimSlash(t.fromPath ?? "");
  if (type === "internal_link") return trimSlash(t.linkTo ?? "");
  return "";
}

export function settledTargets(rows: { type: ChangeType; targetKey: string; target: ChangeTarget }[]): SettledTargets {
  const byUrl = new Set<string>();
  const byKey = new Set<string>();
  const byPage = new Set<string>();
  const types = new Set<ChangeType>();
  for (const r of rows) {
    types.add(r.type);
    byKey.add(`${r.type}\n${r.targetKey}`);
    byPage.add(`${r.type}\n${baseKey(r.target)}`);
    byPage.add(`${r.type}\nurl:${trimSlash(r.target.url)}`);
    byUrl.add(`${r.type}\n${NO_PAGE.includes(r.type) ? "" : trimSlash(r.target.url)}\n${partOf(r.type, r.target)}`);
  }
  return {
    url: (type, url, part = "") => byUrl.has(`${type}\n${NO_PAGE.includes(type) ? "" : trimSlash(url)}\n${type === "image_alt" ? part : trimSlash(part)}`),
    target: (type, target) => byKey.has(`${type}\n${targetKey(target, type)}`),
    page: (type, target) => byPage.has(`${type}\n${baseKey(target)}`) || byPage.has(`${type}\nurl:${trimSlash(target.url)}`),
    any: (type) => types.has(type),
  };
}

export async function loadSettledTargets(db: Db, siteId: string): Promise<SettledTargets> {
  const rows = await db
    .select({ type: changeItems.type, targetKey: changeItems.targetKey, target: changeItems.target })
    .from(changeItems)
    .where(and(eq(changeItems.siteId, siteId), inArray(changeItems.status, SETTLED_STATUSES)));
  return settledTargets(rows.map((r) => ({ ...r, target: r.target as ChangeTarget })));
}

// ------------------------------------------------------------------ edited values

/** Owner edits may be as long as the connector will write (`TEXT_LIMIT`), never longer. */
const PLAIN_LIMIT: Partial<Record<ChangeType, number>> = {
  seo_title: TEXT_LIMIT.seo_title,
  meta_description: TEXT_LIMIT.meta_description,
  image_alt: TEXT_LIMIT.image_alt,
  excerpt: TEXT_LIMIT.excerpt,
  site_tagline: TEXT_LIMIT.site_tagline,
  seo_template: TEXT_LIMIT.seo_template,
};
/** Length caps of the other sanitizers (Task 4), checked first so "too long" is reported as such. */
const MAX_CHARS: Partial<Record<ChangeType, number>> = {
  canonical: TEXT_LIMIT.canonical,
  redirect: TEXT_LIMIT.canonical,
  slug_change: 75,
  schema_jsonld: 20_000,
  robots_txt: 5_000,
  llms_txt: 20_000,
  content_edit: 50_000,
  faq_section: 50_000,
  summary_block: 50_000,
  post_terms: 5_000,
};
const MAX_URL = TEXT_LIMIT.canonical;
const MAX_TERMS = 20;
const MAX_TERM = 100;

function cleanUrl(v: string): string | null {
  const s = v.trim();
  if (s.length > MAX_URL || /[\s<>"'\\]/.test(s)) return null;
  try {
    const url = new URL(s);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.username !== "" || url.password !== "") return null;
  } catch {
    return null;
  }
  return s;
}

function cleanTerms(v: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(v);
  } catch {
    return null;
  }
  const list = (x: unknown): string[] | null => {
    if (!Array.isArray(x) || x.length > MAX_TERMS) return null;
    const out: string[] = [];
    for (const term of x) {
      if (typeof term !== "string") return null;
      const clean = sanitizePlainText(term, MAX_TERM);
      if (clean === null) return null;
      out.push(clean);
    }
    return out;
  };
  if (Array.isArray(parsed)) {
    const terms = list(parsed);
    return terms ? JSON.stringify(terms) : null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const obj = parsed as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 0 || keys.some((k) => k !== "categories" && k !== "tags")) return null;
  const out: Record<string, string[]> = {};
  for (const k of keys) {
    const terms = list(obj[k]);
    if (!terms) return null;
    out[k] = terms;
  }
  return JSON.stringify(out);
}

/**
 * The owner's edit of a proposed value, through the same Task 4 sanitizer as AI output; null
 * when it can't be made safe (or the type has no editable value: `internal_link` and
 * `broken_link_fix` values are fixed forms HUI checks the page against).
 */
export function sanitizeEditedValue(type: ChangeType, value: string): string | null {
  const res = checkEditedValue(type, value);
  return res.ok ? res.value : null;
}

export type EditCheck = { ok: true; value: string } | { ok: false; reason: "too_long" | "invalid" };

/** `sanitizeEditedValue` with the reason it was refused: over the type's length limit, or unsafe/empty. */
export function checkEditedValue(type: ChangeType, value: string): EditCheck {
  const limit = PLAIN_LIMIT[type];
  if (limit !== undefined) {
    const clean = sanitizePlainText(value, Number.MAX_SAFE_INTEGER);
    if (clean === null) return { ok: false, reason: "invalid" };
    return clean.length > limit ? { ok: false, reason: "too_long" } : { ok: true, value: clean };
  }
  const max = MAX_CHARS[type];
  if (max !== undefined && value.trim().length > max) return { ok: false, reason: "too_long" };
  const clean = sanitizeOther(type, value);
  return clean === null ? { ok: false, reason: "invalid" } : { ok: true, value: clean };
}

function sanitizeOther(type: ChangeType, value: string): string | null {
  switch (type) {
    case "content_edit":
    case "faq_section":
    case "summary_block": {
      const html = sanitizeSectionHtml(value);
      return html === "" || normalizeValue(type, html) === null ? null : html;
    }
    case "canonical":
    case "redirect":
      return cleanUrl(value);
    case "slug_change":
      return sanitizeSlug(value);
    case "schema_jsonld":
      return sanitizeJsonLd(value);
    case "robots_txt":
      return sanitizeRobotsTxt(value);
    case "llms_txt":
      return sanitizeLlmsTxt(value);
    case "noindex": {
      const v = value.trim().toLowerCase();
      return v === "index" || v === "noindex" ? v : null;
    }
    case "post_terms":
      return cleanTerms(value);
    default:
      return null;
  }
}

// ------------------------------------------------------------------ owner transitions

const byId = (itemId: string) => eq(changeItems.id, itemId);

/** What the owner was shown: the item's `updatedAt` in ms when the page was rendered. */
export type SeenAt = number;

/** `updated_at` still is what the owner saw (compared to the millisecond, as the page carries it). */
const seenIs = (seenAt: SeenAt) => sql`date_trunc('milliseconds', ${changeItems.updatedAt}) = ${new Date(seenAt).toISOString()}::timestamptz`;

/**
 * pending → approved. An edited value must pass the type's sanitizer and differ from the live
 * value HUI read (`currentValue`); otherwise nothing changes and false is returned.
 *
 * `seenAt` binds the approval to what the owner saw: every change to an item (a proposal run
 * superseding its value, a refresh) moves `updatedAt`, and the UPDATE only matches while it is
 * still the one the page was rendered with. The queue actions always pass it.
 */
export async function approveItem(db: Db, itemId: string, userId: string, editedValue?: string, seenAt?: SeenAt): Promise<boolean> {
  const [row] = await db
    .select({ type: changeItems.type, currentValue: changeItems.currentValue })
    .from(changeItems)
    .where(byId(itemId));
  if (!row) return false;
  let proposedValue: string | undefined;
  if (editedValue !== undefined) {
    const clean = sanitizeEditedValue(row.type, editedValue);
    if (clean === null || editMatchesCurrent(row.type, clean, row.currentValue)) return false;
    proposedValue = clean;
  }
  const now = new Date();
  const updated = await db
    .update(changeItems)
    .set({ status: "approved", approvedBy: userId, approvedAt: now, updatedAt: now, error: null, ...(proposedValue !== undefined ? { proposedValue } : {}) })
    .where(and(byId(itemId), eq(changeItems.status, "pending"), seenAt !== undefined ? seenIs(seenAt) : undefined))
    .returning({ id: changeItems.id });
  return updated.length === 1;
}

/** True when an (already sanitized) edit would leave the live value as it is. */
export function editMatchesCurrent(type: ChangeType, edited: string, currentValue: string | null): boolean {
  return normalizeValue(type, edited) === normalizeValue(type, currentValue);
}

/**
 * Approves pending items of `type` on the site; returns the approved rows (the caller enqueues
 * the WordPress ones). Types in NEVER_AUTO are approved one at a time only.
 *
 * With `seen` (what the queue actions pass) only the listed items are approved, and each only
 * while its `updatedAt` still is the one the page showed: an item a proposal run created or
 * rewrote after the page was rendered is left pending. Without it, every pending item of the type.
 */
export async function approvePendingOfType(
  db: Db,
  siteId: string,
  type: ChangeType,
  userId: string,
  seen?: { id: string; at: SeenAt }[],
): Promise<{ id: string; mode: "wordpress" | "manual" }[]> {
  if (NEVER_AUTO.includes(type)) return [];
  const now = new Date();
  const set = { status: "approved" as const, approvedBy: userId, approvedAt: now, updatedAt: now, error: null };
  const pendingOfType = and(eq(changeItems.siteId, siteId), eq(changeItems.type, type), eq(changeItems.status, "pending"));
  if (!seen) return db.update(changeItems).set(set).where(pendingOfType).returning({ id: changeItems.id, mode: changeItems.mode });
  const approved: { id: string; mode: "wordpress" | "manual" }[] = [];
  const done = new Set<string>();
  for (const { id, at } of seen) {
    if (done.has(id)) continue;
    done.add(id);
    approved.push(
      ...(await db
        .update(changeItems)
        .set(set)
        .where(and(pendingOfType, byId(id), seenIs(at)))
        .returning({ id: changeItems.id, mode: changeItems.mode })),
    );
  }
  return approved;
}

export async function bulkApprove(db: Db, siteId: string, type: ChangeType, userId: string): Promise<number> {
  return (await approvePendingOfType(db, siteId, type, userId)).length;
}

export async function rejectItem(db: Db, itemId: string): Promise<boolean> {
  const updated = await db
    .update(changeItems)
    .set({ status: "rejected", updatedAt: new Date() })
    .where(
      and(
        byId(itemId),
        sql`(${changeItems.status} in ('pending', 'stale', 'failed') or (${changeItems.status} = 'approved' and ${changeItems.appliedAt} is null))`,
      ),
    )
    .returning({ id: changeItems.id });
  return updated.length === 1;
}

/**
 * Puts a just-approved WordPress item back to pending when its apply couldn't be handed to
 * Trigger, so the owner can approve it again. No-op once the task has claimed it.
 */
export async function unapproveItem(db: Db, itemId: string): Promise<boolean> {
  const updated = await db
    .update(changeItems)
    .set({ status: "pending", approvedBy: null, approvedAt: null, updatedAt: new Date() })
    .where(and(byId(itemId), eq(changeItems.status, "approved"), isNull(changeItems.appliedAt)))
    .returning({ id: changeItems.id });
  return updated.length === 1;
}

/**
 * The owner made a manual change by hand. Types HUI can check on the live page wait as
 * `approved` + `markedDoneAt` for the next daily check; the rest go straight to `applied`.
 */
export async function markDone(db: Db, itemId: string, userId: string): Promise<boolean> {
  const [row] = await db.select().from(changeItems).where(byId(itemId));
  if (!row || row.mode !== "manual" || row.markedDoneAt !== null) return false;
  if (row.status !== "pending" && row.status !== "approved") return false;
  const now = new Date();
  const approval = { approvedBy: row.approvedBy ?? userId, approvedAt: row.approvedAt ?? now, markedDoneAt: now, updatedAt: now };
  const set = NOT_READABLE_FROM_HTML.includes(row.type)
    ? { ...approval, status: "applied" as const, appliedAt: now, preChangeValue: row.currentValue, appliedValue: row.proposedValue }
    : { ...approval, status: "approved" as const };
  const updated = await db
    .update(changeItems)
    .set(set)
    .where(and(byId(itemId), eq(changeItems.status, row.status), isNull(changeItems.markedDoneAt)))
    .returning({ id: changeItems.id });
  return updated.length === 1;
}

/**
 * A stale or failed item goes back to the queue with a fresh live value (`"pending"`). When the
 * live value already is the proposal (for example a write that landed before the apply gave
 * up), it becomes `"applied"` instead, keeping the value from before so Undo still works.
 * Returns false when the transition is illegal, when a newer pending proposal already covers
 * the target, or when the live value can't be read (the reason is stored on the item; a
 * rejected login is re-thrown for the caller to mark the connection).
 */
export async function refreshItem(db: Db, itemId: string, connector: Connector): Promise<false | "pending" | "applied"> {
  const [row] = await db.select().from(changeItems).where(byId(itemId));
  if (!row || (row.status !== "stale" && row.status !== "failed")) return false;
  const [newer] = await db
    .select({ id: changeItems.id })
    .from(changeItems)
    .where(
      and(
        eq(changeItems.siteId, row.siteId),
        eq(changeItems.targetKey, row.targetKey),
        eq(changeItems.type, row.type),
        eq(changeItems.status, "pending"),
        ne(changeItems.id, row.id),
      ),
    );
  if (newer) return false;
  const read = await connector.read(row.type, row.target);
  const now = new Date();
  const from = and(byId(itemId), eq(changeItems.status, row.status));
  if (!read.ok) {
    await db.update(changeItems).set({ error: read.reason, updatedAt: now }).where(from);
    return false;
  }
  if (normalizeValue(row.type, read.value) === normalizeValue(row.type, row.proposedValue)) {
    // Only ever written when the live value matched currentValue, so either one is "before".
    const live = await db
      .update(changeItems)
      .set({
        status: "applied",
        appliedAt: now,
        appliedValue: read.value,
        preChangeValue: row.preChangeValue ?? row.currentValue,
        error: null,
        updatedAt: now,
      })
      .where(from)
      .returning({ id: changeItems.id });
    return live.length === 1 ? "applied" : false;
  }
  const updated = await db
    .update(changeItems)
    .set({
      status: "pending",
      currentValue: read.value,
      error: null,
      approvedBy: null,
      approvedAt: null,
      appliedAt: null,
      preChangeValue: null,
      appliedValue: null,
      updatedAt: now,
    })
    .where(from)
    .returning({ id: changeItems.id });
  return updated.length === 1 ? "pending" : false;
}

/**
 * Allows an undo of an item HUI applied on WordPress. Bumps `updatedAt` (so a repeated undo
 * gets a fresh idempotency key) and clears a previous undo's error.
 */
export async function requestUndo(db: Db, itemId: string): Promise<boolean> {
  const updated = await db
    .update(changeItems)
    .set({ error: null, updatedAt: new Date() })
    .where(
      and(
        byId(itemId),
        eq(changeItems.status, "applied"),
        eq(changeItems.mode, "wordpress"),
        sql`${changeItems.appliedAt} is not null`,
      ),
    )
    .returning({ id: changeItems.id });
  return updated.length === 1;
}
