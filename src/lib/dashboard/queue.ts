/**
 * The Review queue tab's data: one site's change items (never another site's), with counts per
 * status and type, and what "Propose fixes now" would do (Ruling P3).
 *
 * Every value shown is prepared here, on the server: HTML types pass `sanitizeSectionHtml`
 * before they reach a component, text files and JSON-LD become a line diff, and the client gets
 * plain serializable data only.
 */
import { and, count, desc, eq, gte, inArray, or, sql } from "drizzle-orm";
import { estimateCostUsd } from "@/lib/ai/prices";
import { NOT_READABLE_FROM_HTML, NOT_READABLE_REASON } from "@/lib/connectors/html-fields";
import { sanitizeSectionHtml } from "@/lib/connectors/sanitize";
import { normalizeValue } from "@/lib/connectors/values";
import { SHOPIFY_PLAN_NEEDED_MESSAGE } from "@/lib/connectors/platform-copy";
import { TEXT_LIMIT } from "@/lib/connectors/wordpress";
import { PAUSED_RUN_MESSAGE } from "@/lib/daily/run-display";
import type { Db } from "@/lib/db/client";
import { changeItems, runs } from "@/lib/db/schema";
import { estimateProposalTokenSplit } from "@/lib/queue/ai-proposals";
import { loadSettledTargets } from "@/lib/queue/items";
import { loadSource } from "@/lib/queue/propose";
import { CHECKED_NEXT_DAILY, INDEX_NOTE, MANUAL_STEP, MARKED_DONE_LABEL, SLUG_NOTE, STATUS_LABEL } from "@/lib/queue/copy";
import {
  CHANGE_STATUSES,
  CHANGE_TYPE_LABEL,
  CHANGE_TYPES,
  NEVER_AUTO,
  SITE_WIDE,
  type ChangeStatus,
  type ChangeTarget,
  type ChangeType,
  type ItemMode,
  isApplyMode,
} from "@/lib/queue/types";

export const PAGE_SIZE = 50;
/** Proposal runs per site: at most one an hour from "Propose fixes now". */
export const PROPOSE_INTERVAL_MS = 60 * 60 * 1000;

export { CHECKED_NEXT_DAILY, INDEX_NOTE, MANUAL_STEP, SLUG_NOTE, STALE_COPY, STATUS_LABEL } from "@/lib/queue/copy";

/** Soft advice only: the server's hard limit is TEXT_LIMIT. */
const EDIT_HINT: Partial<Record<ChangeType, string>> = {
  seo_title: "Titles show in full in search results up to about 60 characters.",
  meta_description: "Descriptions show in full in search results up to about 155 characters.",
  image_alt: "Short alt text works best, about 125 characters at most.",
};
const EDIT_LIMIT: Partial<Record<ChangeType, number>> = TEXT_LIMIT;
/** Values HUI checks the page against in a fixed form, or that have only one sensible value. */
const NOT_EDITABLE: ChangeType[] = ["broken_link_fix", "internal_link", "noindex"];
const HTML_SHOWN: ChangeType[] = ["content_edit", "faq_section", "summary_block", "broken_link_fix", "internal_link"];
const LINE_DIFF: ChangeType[] = ["robots_txt", "llms_txt", "schema_jsonld"];

export type Shown =
  | { kind: "unreadable" }
  | { kind: "none" }
  | { kind: "text"; text: string }
  | { kind: "html"; html: string };

export interface DiffLine {
  op: "same" | "add" | "remove";
  text: string;
}

export interface QueueItemView {
  id: string;
  type: ChangeType;
  typeLabel: string;
  status: ChangeStatus;
  statusLabel: string;
  mode: ItemMode;
  auto: boolean;
  /** The page's address; null for a whole-site change. */
  pageUrl: string | null;
  reason: string;
  current: Shown;
  proposed: Shown;
  /** robots.txt, llms.txt and JSON-LD: current vs proposed, line by line. */
  diff: DiffLine[] | null;
  slugChange: { from: string; to: string } | null;
  /** A fixed explanation for the type (URL change, noindex → index). */
  note: string | null;
  /** The proposed value as stored, for Edit. */
  rawProposed: string;
  /**
   * What Copy gives a manual item's owner: the value, wrapped in HUI's markers for the types the
   * daily check can only find by them (FAQ, summary, structured data).
   */
  copyText: string;
  /** The item's `updatedAt` (ms) as shown: an approval is only taken while it is still this. */
  seen: number;
  editable: boolean;
  editLimit: number | null;
  editHint: string | null;
  manualStep: string | null;
  /** Under "Mark as done". */
  doneNote: string;
  markedDone: boolean;
  /** Applied only on the owner's word (manual, marked done, a type HUI can't read): not confirmed live. */
  selfReported: boolean;
  canUndo: boolean;
  /** `applied`: a note (e.g. saved but not served). `failed`: why it failed. Else a neutral note. */
  error: string | null;
  /** Failed because the site's store has no HUI plan in Shopify: the plan link shows beside Refresh. */
  planNeeded: boolean;
  createdAt: string;
}

export interface QueueFilters {
  type?: ChangeType;
  status?: ChangeStatus;
  page?: number;
}

export interface QueueView {
  items: QueueItemView[];
  filters: { type?: ChangeType; status?: ChangeStatus };
  page: number;
  pageCount: number;
  /** Items matching the filters. */
  total: number;
  /** Site-wide, all types. */
  statusCounts: Record<ChangeStatus, number>;
  /** Site-wide, all statuses; only types with items, in CHANGE_TYPES order. */
  typeCounts: { type: ChangeType; label: string; count: number }[];
  /**
   * Pending items per type; `bulk` false for types approved one at a time. `seen`: exactly the
   * items "Approve all" covers (id + `updatedAt` in ms), so nothing added or rewritten after the
   * page was rendered is approved with them.
   */
  pendingByType: { type: ChangeType; label: string; count: number; bulk: boolean; seen: { id: string; at: number }[] }[];
}

/** Untrusted query values to filters; unknown values are dropped. */
export function parseQueueFilters(q: { [key: string]: string | string[] | undefined }): QueueFilters {
  const one = (v: string | string[] | undefined) => (typeof v === "string" ? v : undefined);
  const type = one(q.type);
  const status = one(q.status);
  const page = Number(one(q.page));
  return {
    ...(type && (CHANGE_TYPES as readonly string[]).includes(type) ? { type: type as ChangeType } : {}),
    ...(status && (CHANGE_STATUSES as readonly string[]).includes(status) ? { status: status as ChangeStatus } : {}),
    ...(Number.isInteger(page) && page > 1 ? { page } : {}),
  };
}

// ------------------------------------------------------------------ value display

const isHttp = (u: string) => /^https?:\/\//i.test(u);

function formatTerms(raw: string): string {
  try {
    const v: unknown = JSON.parse(raw);
    const list = (x: unknown) => (Array.isArray(x) ? x.filter((t): t is string => typeof t === "string").join(", ") : "");
    if (Array.isArray(v)) return list(v);
    if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      return [o.categories !== undefined ? `Categories: ${list(o.categories) || "none"}` : null, o.tags !== undefined ? `Tags: ${list(o.tags) || "none"}` : null]
        .filter(Boolean)
        .join(". ");
    }
  } catch {
    // shown as stored
  }
  return raw;
}

function shown(type: ChangeType, value: string | null): Shown {
  if (value === null || value.trim() === "") return { kind: "none" };
  if (HTML_SHOWN.includes(type)) {
    const html = sanitizeSectionHtml(value);
    return html === "" ? { kind: "none" } : { kind: "html", html };
  }
  if (type === "post_terms") return { kind: "text", text: formatTerms(value) };
  return { kind: "text", text: value };
}

function prettyJson(raw: string | null): string {
  if (raw === null) return "";
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

const toLines = (s: string) => (s === "" ? [] : s.replace(/\r\n?/g, "\n").split("\n"));

/** Line diff (longest common subsequence): removed lines before added ones at each change. */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = toLines(before);
  const b = toLines(after);
  const n = a.length;
  const m = b.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ op: "same", text: a[i] });
      i++;
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) out.push({ op: "remove", text: a[i++] });
    else out.push({ op: "add", text: b[j++] });
  }
  while (i < n) out.push({ op: "remove", text: a[i++] });
  while (j < m) out.push({ op: "add", text: b[j++] });
  return out;
}

function slugUrl(pageUrl: string, slug: string): string {
  try {
    const url = new URL(pageUrl);
    const parts = url.pathname.split("/");
    const trailing = parts[parts.length - 1] === "";
    const idx = trailing ? parts.length - 2 : parts.length - 1;
    if (idx < 1) return pageUrl;
    parts[idx] = slug;
    url.pathname = parts.join("/");
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return pageUrl;
  }
}

function addressOf(path: string, base: string): string {
  try {
    return new URL(path, base).toString();
  } catch {
    return path;
  }
}

type Row = typeof changeItems.$inferSelect;

/**
 * The text a manual item's owner pastes. The daily check finds an FAQ or summary only between
 * HUI's two comment lines and structured data only in a script tagged `data-hui="1"`, so Copy
 * includes them (MANUAL_STEP says to keep them).
 */
export function manualCopyText(type: ChangeType, proposedValue: string): string {
  if (type === "faq_section" || type === "summary_block") {
    const marker = type === "faq_section" ? "faq" : "summary";
    return `<!-- hui:${marker} -->\n${proposedValue}\n<!-- /hui:${marker} -->`;
  }
  if (type === "schema_jsonld") {
    // "<" escaped so the JSON can never close the script tag; it parses to the same value.
    return `<script type="application/ld+json" data-hui="1">\n${prettyJson(proposedValue).replace(/</g, "\\u003c")}\n</script>`;
  }
  return proposedValue;
}

export function toItemView(row: Row): QueueItemView {
  const type = row.type;
  const target = row.target as ChangeTarget;
  const wholeSite = SITE_WIDE.includes(type) || target.objectType === "site";
  // A redirect is site-level, but it is about one old address: show that address.
  const pageUrl = type === "redirect" && target.fromPath ? addressOf(target.fromPath, target.url) : wholeSite ? null : target.url;
  const selfReported = row.status === "applied" && row.mode === "manual" && row.markedDoneAt !== null && NOT_READABLE_FROM_HTML.includes(type);
  const unreadable = row.currentValue === null && row.mode === "manual" && NOT_READABLE_FROM_HTML.includes(type);
  let current: Shown = unreadable ? { kind: "unreadable" } : shown(type, row.currentValue);
  let proposed = shown(type, row.proposedValue);
  let diff: DiffLine[] | null = null;
  if (LINE_DIFF.includes(type)) {
    const fmt = type === "schema_jsonld" ? prettyJson : (s: string | null) => s ?? "";
    diff = lineDiff(unreadable ? "" : fmt(row.currentValue), fmt(row.proposedValue));
    if (type === "schema_jsonld" && current.kind === "text") current = { kind: "text", text: fmt(row.currentValue) };
    if (type === "schema_jsonld") proposed = { kind: "text", text: fmt(row.proposedValue) };
  }
  let slugChange: QueueItemView["slugChange"] = null;
  let note: string | null = null;
  if (type === "slug_change") {
    if (pageUrl && isHttp(pageUrl)) slugChange = { from: pageUrl, to: slugUrl(pageUrl, row.proposedValue) };
    note = SLUG_NOTE;
  }
  if (type === "noindex" && normalizeValue("noindex", row.proposedValue) === "index" && normalizeValue("noindex", row.currentValue) !== "index") {
    note = INDEX_NOTE;
  }
  return {
    id: row.id,
    type,
    typeLabel: CHANGE_TYPE_LABEL[type] ?? type,
    status: row.status,
    statusLabel: selfReported ? MARKED_DONE_LABEL : (STATUS_LABEL[row.status] ?? row.status),
    mode: row.mode,
    auto: row.auto,
    pageUrl,
    reason: row.reason,
    current,
    proposed,
    diff,
    slugChange,
    note,
    rawProposed: type === "schema_jsonld" ? prettyJson(row.proposedValue) : row.proposedValue,
    copyText: row.mode === "manual" ? manualCopyText(type, row.proposedValue) : row.proposedValue,
    seen: row.updatedAt.getTime(),
    editable: !NOT_EDITABLE.includes(type),
    editLimit: EDIT_LIMIT[type] ?? null,
    editHint: EDIT_HINT[type] ?? null,
    manualStep: row.mode === "manual" ? MANUAL_STEP[type] : null,
    doneNote: NOT_READABLE_FROM_HTML.includes(type) ? NOT_READABLE_REASON : CHECKED_NEXT_DAILY,
    markedDone: row.markedDoneAt !== null,
    selfReported,
    canUndo: row.status === "applied" && isApplyMode(row.mode) && row.appliedAt !== null,
    error: row.error,
    planNeeded: row.status === "failed" && row.error === SHOPIFY_PLAN_NEEDED_MESSAGE,
    createdAt: row.createdAt.toISOString(),
  };
}

// ------------------------------------------------------------------ the view

export async function buildQueueView(db: Db, siteId: string, filters: QueueFilters = {}): Promise<QueueView> {
  const site = eq(changeItems.siteId, siteId);
  const where = and(
    site,
    filters.type ? eq(changeItems.type, filters.type) : undefined,
    filters.status ? eq(changeItems.status, filters.status) : undefined,
  );
  const [counts, [{ total }], pendingRows] = await Promise.all([
    db
      .select({ type: changeItems.type, status: changeItems.status, n: count() })
      .from(changeItems)
      .where(site)
      .groupBy(changeItems.type, changeItems.status),
    db.select({ total: count() }).from(changeItems).where(where),
    // Every pending item, not only this page of the list: "Approve all" names them one by one.
    db
      .select({ id: changeItems.id, type: changeItems.type, updatedAt: changeItems.updatedAt })
      .from(changeItems)
      .where(and(site, eq(changeItems.status, "pending"))),
  ]);
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(Math.max(1, filters.page ?? 1), pageCount);
  const rows = await db
    .select()
    .from(changeItems)
    .where(where)
    .orderBy(desc(changeItems.createdAt), desc(changeItems.id))
    .limit(PAGE_SIZE)
    .offset((page - 1) * PAGE_SIZE);

  const statusCounts = Object.fromEntries(CHANGE_STATUSES.map((s) => [s, 0])) as Record<ChangeStatus, number>;
  const byType = new Map<ChangeType, number>();
  const pendingType = new Map<ChangeType, { id: string; at: number }[]>();
  for (const c of counts) {
    statusCounts[c.status] = (statusCounts[c.status] ?? 0) + c.n;
    byType.set(c.type, (byType.get(c.type) ?? 0) + c.n);
  }
  for (const r of pendingRows) pendingType.set(r.type, [...(pendingType.get(r.type) ?? []), { id: r.id, at: r.updatedAt.getTime() }]);
  const ordered = CHANGE_TYPES.filter((t) => byType.has(t));
  return {
    items: rows.map(toItemView),
    filters: { ...(filters.type ? { type: filters.type } : {}), ...(filters.status ? { status: filters.status } : {}) },
    page,
    pageCount,
    total,
    statusCounts,
    typeCounts: ordered.map((type) => ({ type, label: CHANGE_TYPE_LABEL[type], count: byType.get(type)! })),
    pendingByType: CHANGE_TYPES.filter((t) => pendingType.has(t)).map((type) => ({
      type,
      label: CHANGE_TYPE_LABEL[type],
      count: pendingType.get(type)!.length,
      bulk: !NEVER_AUTO.includes(type),
      seen: NEVER_AUTO.includes(type) ? [] : pendingType.get(type)!,
    })),
  };
}

/** Pending items per site, for the dashboard cards. */
export async function pendingCounts(db: Db, siteIds: string[]): Promise<Map<string, number>> {
  if (siteIds.length === 0) return new Map();
  const rows = await db
    .select({ siteId: changeItems.siteId, n: count() })
    .from(changeItems)
    .where(and(inArray(changeItems.siteId, siteIds), eq(changeItems.status, "pending")))
    .groupBy(changeItems.siteId);
  return new Map(rows.map((r) => [r.siteId, r.n]));
}

// ------------------------------------------------------------------ propose now (Ruling P3)

/** A succeeded run that really ran: not one skipped because its site was paused (no findings, no snapshots). */
const ranForReal = sql`${runs.error} is distinct from ${PAUSED_RUN_MESSAGE}`;

/** The latest succeeded daily run or audit of the site (never a paused skip): what a proposal run works from. */
export async function latestSourceRun(db: Db, siteId: string) {
  const [run] = await db
    .select()
    .from(runs)
    .where(and(eq(runs.siteId, siteId), eq(runs.status, "succeeded"), ranForReal, or(eq(runs.type, "daily"), eq(runs.type, "audit"))))
    .orderBy(desc(sql`coalesce(${runs.finishedAt}, ${runs.startedAt})`))
    .limit(1);
  return run ?? null;
}

/**
 * True when a proposal run for the site may already be under way or ran within the hour:
 * - a proposal run is queued or running (any age), or started / was handed off in the last hour;
 * - or an eligible source run (daily, or a beta/paid audit) finished in the last hour. Its
 *   automatic proposal run (`proposeAfterRun`) is enqueued as it finishes, before that run has
 *   a `runs` row, so the source run's finish time is the enqueue marker.
 */
export async function proposedRecently(db: Db, siteId: string, now: Date): Promise<boolean> {
  const since = new Date(now.getTime() - PROPOSE_INTERVAL_MS);
  const [proposal] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        eq(runs.siteId, siteId),
        eq(runs.type, "proposal"),
        or(inArray(runs.status, ["queued", "running"]), gte(runs.startedAt, since), gte(runs.enqueuedAt, since)),
      ),
    )
    .limit(1);
  if (proposal) return true;
  const [source] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        eq(runs.siteId, siteId),
        eq(runs.status, "succeeded"),
        ranForReal,
        or(eq(runs.type, "daily"), and(eq(runs.type, "audit"), inArray(runs.mode, ["beta", "paid"]))),
        gte(runs.finishedAt, since),
      ),
    )
    .limit(1);
  return source !== undefined;
}

export interface ProposeState {
  /** False when there is no succeeded daily run or audit to work from. */
  hasSource: boolean;
  recent: boolean;
  hasKey: boolean;
  /** The work runs on HUI's free key (the owner has none of their own). */
  houseKey: boolean;
  /** Expected tokens on the owner's key; null without a key. */
  tokens: number | null;
  /** Estimated USD; null when the model's price is unknown (never 0 for unknown). */
  costUsd: number | null;
}

/** The account's models, from `getActiveKey` (null: no key; `source` "house": HUI's free key). */
export type ProposeCredential = { model: string; writerModel: string | null; source?: "own" | "house" } | null;

/**
 * What the confirm step says before "Propose fixes now": the expected tokens of a run on the
 * latest source run (`estimateProposalTokenSplit`), priced at the owner's models when known.
 * `credential` is the same summary the page's no-key notice uses.
 */
export async function buildProposeState(db: Db, siteId: string, credential: ProposeCredential, siteUrl: string, now: Date): Promise<ProposeState> {
  const [run, recent] = await Promise.all([latestSourceRun(db, siteId), proposedRecently(db, siteId, now)]);
  const cred = credential;
  const state: ProposeState = { hasSource: run !== null, recent, hasKey: cred !== null, houseKey: cred?.source === "house", tokens: null, costUsd: null };
  if (!run || !cred) return state;
  const [{ findings, snapshots }, settled] = await Promise.all([loadSource(db, run), loadSettledTargets(db, siteId)]);
  // The same filter the proposer uses: what already has an item costs nothing.
  const split = estimateProposalTokenSplit({ findings, snapshots, siteUrl, settled });
  state.tokens = split.input + split.output;
  if (state.houseKey) {
    state.costUsd = 0;
    return state;
  }
  // Priced at the dearer of the owner's two models; unknown price for either: no estimate.
  const models = [cred.model, ...(cred.writerModel && cred.writerModel !== cred.model ? [cred.writerModel] : [])];
  const costs = models.map((m) => estimateCostUsd(m, split.input, split.output));
  state.costUsd = costs.some((c) => c === null) ? null : Math.max(...(costs as number[]));
  return state;
}
