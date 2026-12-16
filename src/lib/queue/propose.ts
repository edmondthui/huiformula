/**
 * A proposal run: turns a succeeded audit's or daily run's findings into change items.
 *
 * 1. Refreshes the site's connection (capabilities or scopes may have changed), then builds the connector.
 * 2. Checks manual items the owner marked as done against the live page.
 * 3. Deterministic drafts (`from-findings.ts`), then the AI hook (Task 11) when given.
 *    Every draft's current value is read through a connector, never taken from the crawl; a
 *    value that can't be read means no item. `mode` is the connector's platform (`wordpress` or
 *    `shopify`) only when that connector can change that type on that target; otherwise the item is `manual` and its
 *    value is read from the live page. (Shopify: also `manual` when the store can't give the value.)
 * 4. Auto mode: an item whose type the owner switched on (never a NEVER_AUTO type) and that HUI
 *    can write is approved with `auto = true` and handed to the apply task.
 *
 * Logs carry error names only: no secrets, no page content, no addresses.
 */
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { markConnectionError, refreshConnection } from "@/lib/connectors/connections";
import { linkedForm, NOT_READABLE_FROM_HTML } from "@/lib/connectors/html-fields";
import { isShopifyNotFound } from "@/lib/connectors/shopify";
import { ConnectorError, type Connector } from "@/lib/connectors/types";
import { normalizeValue } from "@/lib/connectors/values";
import { sitemapLines } from "@/lib/connectors/wordpress";
import { connectionAuthMessage, writePlatformOf } from "@/lib/connectors/platform-copy";
import type { PageSnapshot } from "@/lib/crawl/types";
import type { Db } from "@/lib/db/client";
import { changeItems, dailyReadouts, findings as findingsTable, pageSnapshots, pageState, runs, siteSettings, sites } from "@/lib/db/schema";
import { enqueueChangeItem } from "./enqueue";
import { deterministicDrafts, type DraftSite, type SourceFinding } from "./from-findings";
import { checkEditedValue, upsertProposal } from "./items";
import { APPLY_MODES, NEVER_AUTO, siteTarget, type ChangeTarget, type ChangeType, type ItemMode } from "./types";

export const NOT_FOUND_YET = "Not found on the live page yet.";

/** What an AI proposer gets to work with. */
export interface ProposalContext {
  siteId: string;
  accountId: string;
  siteUrl: string;
  sourceRunId: string;
  proposalRunId: string;
  findings: SourceFinding[];
  snapshots: PageSnapshot[];
  /** Resolve targets with it; read current values with it to write the prompts. */
  connector: Connector;
}

/** An AI proposal. `proposedValue` must already have passed the type's sanitizer. */
export interface AiDraft {
  type: ChangeType;
  /** Resolved through `ctx.connector` (site-wide types: `siteTarget`). */
  target: ChangeTarget;
  proposedValue: string;
  reason: string;
  findingCode?: string | null;
}

export type AiOutcome = "ran" | "no_key" | "over_cap" | "nothing_to_do" | "budget_hit";

/**
 * The AI hook (Task 11 implements it). The token budget, key and models are bound when the
 * proposer is created; `proposeChanges` re-reads every draft's current value itself, decides
 * its mode and stores it.
 */
export interface AiProposer {
  propose(ctx: ProposalContext): Promise<{ drafts: AiDraft[]; outcome: AiOutcome }>;
}

export interface ProposeDeps {
  /** The site's connector, or a factory called after the connection refresh (so capabilities are fresh). */
  connector: Connector | (() => Promise<Connector>);
  /** Reads the live page for manual items; defaults to `connector`. */
  pageReader?: Connector;
  ai?: AiProposer;
  /** Hands an approved item to the apply task. Default `enqueueChangeItem(id, "apply", db)`. */
  enqueue?: (itemId: string) => Promise<void>;
  /** Default `refreshConnection(db, siteId)`. */
  refresh?: (siteId: string) => Promise<unknown>;
  now?: () => Date;
}

export interface ProposeResult {
  /** Items inserted or superseded by this run. */
  created: string[];
  autoApproved: string[];
  verified: { applied: number; reopened: number };
  ai: AiOutcome | "error" | null;
}

const logName = (what: string, err: unknown) => console.warn(what, err instanceof Error ? err.name : "unknown");

/** Stops the run's platform work once its credentials are rejected (the connection is marked). */
class AuthStop extends Error {}

export async function proposeChanges(
  db: Db,
  args: { siteId: string; sourceRunId: string; proposalRunId: string },
  deps: ProposeDeps,
): Promise<ProposeResult> {
  const { siteId, sourceRunId, proposalRunId } = args;
  const now = deps.now ?? (() => new Date());
  const result: ProposeResult = { created: [], autoApproved: [], verified: { applied: 0, reopened: 0 }, ai: null };

  const [site] = await db.select().from(sites).where(eq(sites.id, siteId));
  const [run] = await db.select().from(runs).where(eq(runs.id, sourceRunId));
  if (!site || !run || run.siteId !== siteId || run.status !== "succeeded") return result;

  try {
    await (deps.refresh ?? ((id: string) => refreshConnection(db, id)))(siteId);
  } catch (err) {
    logName("proposals: connection refresh failed", err);
  }
  const connector = typeof deps.connector === "function" ? await deps.connector() : deps.connector;
  const reader = deps.pageReader ?? connector;
  const onPlatform = (type: ChangeType, target: ChangeTarget) => connector.platform !== "manual" && connector.supports(type, target);

  let stopped = false;
  /** Runs one step; rejected platform credentials mark the connection and stops further steps. */
  async function guarded<T>(what: string, step: () => Promise<T>): Promise<T | null> {
    if (stopped) return null;
    try {
      return await step();
    } catch (err) {
      if (err instanceof AuthStop || (err instanceof ConnectorError && err.authFailed)) {
        stopped = true;
        await markConnectionError(db, siteId, connectionAuthMessage(writePlatformOf(connector)));
        return null;
      }
      logName(what, err);
      return null;
    }
  }

  result.verified = (await guarded("proposals: verification failed", () => verifyManualItems(db, siteId, reader, now))) ?? result.verified;

  const { findings, snapshots } = await loadSource(db, run);
  const draftSite = await guarded("proposals: site context failed", () => siteContext(site.url, findings, connector, reader));

  const resolved = new Map<string, Promise<ChangeTarget>>();
  const resolve = (url: string) => {
    if (!resolved.has(url)) {
      resolved.set(
        url,
        connector.resolve(url).catch((err: unknown) => {
          if (err instanceof ConnectorError && err.authFailed) throw new AuthStop();
          return { url, objectType: null, objectId: null };
        }),
      );
    }
    return resolved.get(url)!;
  };

  /**
   * Reads the live value, decides the mode and stores the proposal (no item when the read fails).
   * Shopify only: a value the store's own content doesn't hold exactly once (an image that matches
   * no media file or several, a section, link or phrase that isn't in the body) is not a lost
   * finding but the owner's to change, so it is read from the live page and stored as a manual
   * item. Any other failed read (a passing fault, an unexpected reply, an object that is gone)
   * makes no item; the next run reads it again.
   */
  async function store(type: ChangeType, target: ChangeTarget, proposed: (current: string | null) => { value: string; target?: Partial<ChangeTarget> } | null, meta: { reason: string; findingCode: string | null }): Promise<void> {
    let wp = onPlatform(type, target);
    let read = await (wp ? connector : reader).read(type, target);
    if (!read.ok && !read.transient && wp && connector.platform === "shopify" && isShopifyNotFound(read.reason) && reader !== connector) {
      wp = false;
      read = await reader.read(type, target);
    }
    if (!read.ok) return;
    const built = proposed(read.value);
    if (!built) return;
    const finalTarget = built.target ? { ...target, ...built.target } : target;
    const mode: ItemMode = wp && connector.platform !== "manual" && onPlatform(type, finalTarget) ? connector.platform : "manual";
    const res = await upsertProposal(db, {
      siteId,
      type,
      target: finalTarget,
      currentValue: read.value,
      proposedValue: built.value,
      reason: meta.reason,
      findingCode: meta.findingCode,
      sourceRunId,
      mode,
    });
    if ("id" in res && !result.created.includes(res.id)) result.created.push(res.id);
  }

  if (draftSite) {
    for (const spec of deterministicDrafts(findings, snapshots, draftSite)) {
      await guarded("proposals: draft failed", async () => {
        const base = spec.siteWide ? siteTarget(site.url) : await resolve(spec.url);
        await store(spec.type, { ...base, ...spec.target }, (current) => spec.build(current), spec);
      });
    }
  }

  if (deps.ai && !stopped) {
    const ctx: ProposalContext = { siteId, accountId: site.accountId, siteUrl: site.url, sourceRunId, proposalRunId, findings, snapshots, connector };
    try {
      const { drafts, outcome } = await deps.ai.propose(ctx);
      result.ai = outcome;
      for (const draft of drafts) {
        await guarded("proposals: AI draft failed", () =>
          store(draft.type, draft.target, (current) => aiValue(draft, current), { reason: draft.reason, findingCode: draft.findingCode ?? null }),
        );
      }
    } catch (err) {
      result.ai = "error";
      if (err instanceof ConnectorError && err.authFailed) {
        stopped = true;
        await markConnectionError(db, siteId, connectionAuthMessage(writePlatformOf(connector)));
      } else {
        logName("proposals: AI proposer failed", err);
      }
    }
  }

  const [settings] = await db.select({ autoTypes: siteSettings.autoTypes }).from(siteSettings).where(eq(siteSettings.siteId, siteId));
  const autoTypes = (settings?.autoTypes ?? []).filter((t) => !NEVER_AUTO.includes(t));
  // After a rejected login nothing is handed to the apply task: it would only fail.
  if (!stopped && autoTypes.length > 0 && result.created.length > 0) {
    const candidates = await db
      .select({ id: changeItems.id })
      .from(changeItems)
      .where(
        and(
          inArray(changeItems.id, result.created),
          eq(changeItems.status, "pending"),
          inArray(changeItems.mode, [...APPLY_MODES]),
          inArray(changeItems.type, autoTypes),
        ),
      );
    for (const { id } of candidates) {
      if (await autoApprove(db, id, site.accountId, deps.enqueue ?? ((itemId) => enqueueChangeItem(itemId, "apply", db)), now)) {
        result.autoApproved.push(id);
      }
    }
  }
  return result;
}

/**
 * AI output is untrusted: a value the type's sanitizer would change is dropped, never stored
 * cleaned-up. A section with images, tables or figures is never rewritten (the write would be lossy).
 */
function aiValue(draft: AiDraft, current: string | null): { value: string } | null {
  // An empty section can't be written back (no apply, no undo).
  if (draft.type === "content_edit" && (current === null || current.trim() === "" || /<(img|table|figure)\b/i.test(current))) return null;
  if (draft.type === "broken_link_fix") return { value: draft.proposedValue };
  if (draft.type === "internal_link") {
    // The fixed linked form of a phrase to a page on this site, nothing else.
    const { anchorText, linkTo } = draft.target;
    if (!anchorText || !linkTo || !sameSiteUrl(linkTo, draft.target.url)) return null;
    return draft.proposedValue === linkedForm(anchorText, linkTo) ? { value: draft.proposedValue } : null;
  }
  const check = checkEditedValue(draft.type, draft.proposedValue);
  if (!check.ok || normalizeValue(draft.type, check.value) !== normalizeValue(draft.type, draft.proposedValue)) return null;
  return { value: check.value };
}

function sameSiteUrl(url: string, pageUrl: string): boolean {
  try {
    const a = new URL(url);
    return (a.protocol === "https:" || a.protocol === "http:") && a.host === new URL(pageUrl).host && a.username === "" && a.password === "";
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ source data

/**
 * Audits store findings and page snapshots per run. Daily runs store only finding keys
 * (`code|url`) in their readout and keep page snapshots in `page_state`; their findings carry
 * no evidence, and the drafts work it out from the snapshots.
 */
export async function loadSource(db: Db, run: typeof runs.$inferSelect): Promise<{ findings: SourceFinding[]; snapshots: PageSnapshot[] }> {
  if (run.type === "daily") {
    const [readout] = await db.select({ data: dailyReadouts.data }).from(dailyReadouts).where(eq(dailyReadouts.runId, run.id));
    const keys = (readout?.data as { checks?: { keys?: unknown } } | undefined)?.checks?.keys;
    const findings = (Array.isArray(keys) ? keys : [])
      .filter((k): k is string => typeof k === "string" && k.includes("|"))
      .map((k) => {
        const i = k.indexOf("|");
        return { code: k.slice(0, i), url: k.slice(i + 1) || null, evidence: {} };
      });
    const state = await db.select({ snapshot: pageState.snapshot }).from(pageState).where(eq(pageState.siteId, run.siteId));
    return { findings, snapshots: state.map((s) => s.snapshot) };
  }
  const rows = await db
    .select({ code: findingsTable.code, url: findingsTable.url, evidence: findingsTable.evidence })
    .from(findingsTable)
    .where(eq(findingsTable.runId, run.id));
  const snaps = await db.select({ data: pageSnapshots.data }).from(pageSnapshots).where(eq(pageSnapshots.runId, run.id));
  return {
    findings: rows.map((r) => ({ code: r.code, url: r.url, evidence: (r.evidence ?? {}) as Record<string, unknown> })),
    snapshots: snaps.map((s) => s.data as PageSnapshot),
  };
}

const ROBOTS_CODES = ["AI_CRAWLERS_BLOCKED", "NO_ROBOTS"];
const MAX_TEMPLATE_LOOKUPS = 200;

/**
 * What the drafts need beyond findings and snapshots: robots.txt as served plus the Sitemap
 * lines to keep, and which TITLE_LENGTH pages are posts or pages (templates).
 */
async function siteContext(siteUrl: string, findings: SourceFinding[], connector: Connector, reader: Connector): Promise<DraftSite> {
  const ctx: DraftSite = { url: siteUrl };
  const codes = new Set(findings.map((f) => f.code));

  if (ROBOTS_CODES.some((c) => codes.has(c))) {
    const robots = await robotsContext(siteUrl, connector, reader);
    if (robots) {
      // The crawler looks for /sitemap.xml when robots.txt names none; no NO_SITEMAP means it found one there.
      if (robots.sitemaps.length === 0 && !codes.has("NO_SITEMAP")) robots.sitemaps = [`Sitemap: ${new URL(siteUrl).origin}/sitemap.xml`];
      ctx.robots = robots;
    }
  }

  const titleUrls = [...new Set(findings.filter((f) => f.code === "TITLE_LENGTH" && f.url).map((f) => f.url!))];
  if (titleUrls.length > 0 && connector.platform !== "manual" && connector.supports("seo_template")) {
    const objectTypes = new Map<string, ChangeTarget["objectType"]>();
    for (const url of titleUrls.slice(0, MAX_TEMPLATE_LOOKUPS)) {
      try {
        objectTypes.set(url, (await connector.resolve(url)).objectType);
      } catch (err) {
        if (err instanceof ConnectorError && err.authFailed) throw err;
        objectTypes.set(url, null);
      }
    }
    ctx.templates = true;
    ctx.objectTypes = objectTypes;
  }
  return ctx;
}

async function robotsContext(siteUrl: string, connector: Connector, reader: Connector): Promise<{ served: string | null; sitemaps: string[] } | null> {
  if (connector.robotsTxt) {
    try {
      const info = await connector.robotsTxt();
      return { served: info.served, sitemaps: [...info.sitemaps] };
    } catch (err) {
      if (err instanceof ConnectorError && err.authFailed) throw err;
      return null;
    }
  }
  const read = await reader.read("robots_txt", siteTarget(siteUrl));
  if (!read.ok) return null;
  return { served: read.value, sitemaps: read.value ? sitemapLines(read.value) : [] };
}

// ------------------------------------------------------------------ auto mode

/** pending → approved with `auto`; back to pending when the hand-off fails. */
async function autoApprove(db: Db, itemId: string, accountId: string, enqueue: (id: string) => Promise<void>, now: () => Date): Promise<boolean> {
  const at = now();
  const approved = await db
    .update(changeItems)
    .set({ status: "approved", auto: true, approvedBy: accountId, approvedAt: at, updatedAt: at, error: null })
    .where(and(eq(changeItems.id, itemId), eq(changeItems.status, "pending"), inArray(changeItems.mode, [...APPLY_MODES])))
    .returning({ id: changeItems.id });
  if (approved.length === 0) return false;
  try {
    await enqueue(itemId);
    return true;
  } catch (err) {
    logName("proposals: auto apply hand-off failed", err);
    await db
      .update(changeItems)
      .set({ status: "pending", auto: false, approvedBy: null, approvedAt: null, updatedAt: now() })
      .where(and(eq(changeItems.id, itemId), eq(changeItems.status, "approved"), sql`${changeItems.appliedAt} is null`));
    return false;
  }
}

// ------------------------------------------------------------------ manual verification

/**
 * Manual items the owner marked as done (`approved` + `markedDoneAt`, types readable from the
 * page): the live value equals the proposal → `applied`; otherwise back to `pending` with
 * NOT_FOUND_YET. A page that couldn't be loaded is checked again next time.
 */
async function verifyManualItems(db: Db, siteId: string, reader: Connector, now: () => Date): Promise<{ applied: number; reopened: number }> {
  const counts = { applied: 0, reopened: 0 };
  const rows = await db
    .select()
    .from(changeItems)
    .where(and(eq(changeItems.siteId, siteId), eq(changeItems.status, "approved"), eq(changeItems.mode, "manual"), isNotNull(changeItems.markedDoneAt)));
  for (const row of rows) {
    if (NOT_READABLE_FROM_HTML.includes(row.type)) continue;
    const read = await reader.read(row.type, row.target);
    if (!read.ok && read.transient) continue;
    const at = now();
    const waiting = and(eq(changeItems.id, row.id), eq(changeItems.status, "approved"), isNotNull(changeItems.markedDoneAt));
    if (read.ok && normalizeValue(row.type, read.value) === normalizeValue(row.type, row.proposedValue)) {
      const done = await db
        .update(changeItems)
        .set({ status: "applied", appliedAt: at, appliedValue: read.value, preChangeValue: row.currentValue, error: null, updatedAt: at })
        .where(waiting)
        .returning({ id: changeItems.id });
      counts.applied += done.length;
      continue;
    }
    // At most one pending row per target and type: leave it if another one is already waiting.
    const reopened = await db
      .update(changeItems)
      .set({ status: "pending", markedDoneAt: null, approvedBy: null, approvedAt: null, error: NOT_FOUND_YET, updatedAt: at })
      .where(
        and(
          waiting,
          sql`not exists (select 1 from ${changeItems} as other where other.site_id = ${row.siteId} and other.target_key = ${row.targetKey} and other.type = ${row.type} and other.status = 'pending' and other.id <> ${row.id})`,
        ),
      )
      .returning({ id: changeItems.id });
    counts.reopened += reopened.length;
  }
  return counts;
}
