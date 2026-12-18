import { Inbox } from "lucide-react";
import Link from "next/link";
import { EmptyState, Notice, TEXT_LINK } from "@/components/app/ui";
import { Button } from "@/components/ui/button";
import { GatedTab } from "@/components/site/gated-tab";
import { ProposeButton } from "@/components/site/propose-button";
import { QueueItem } from "@/components/site/queue-item";
import { MOVE_PLAN_LABEL, movePlanHref } from "@/components/site/shopify-plan";
import { bulkApproveType } from "@/app/(app)/sites/[siteId]/queue/actions";
import { HouseKeyNotice } from "@/components/app/house-key-notice";
import { getActiveKey } from "@/lib/ai/credentials";
import { PAUSED_SITE_LABEL } from "@/lib/billing/plans";
import { PLAN_LINK_LABEL, PLAN_PICKER_PATH } from "@/lib/billing/plan-links";
import { getConnectionSummary } from "@/lib/connectors/connections";
import { buildProposeState, buildQueueView, parseQueueFilters, STATUS_LABEL, type QueueView } from "@/lib/dashboard/queue";
import { requireSiteContext } from "@/lib/dashboard/site-context";
import { db } from "@/lib/db/client";
import { CHANGE_STATUSES } from "@/lib/queue/types";

type Query = { [key: string]: string | string[] | undefined };

export const EMPTY_COPY = "Nothing to review. HUI proposes fixes after each daily check.";
export const NO_KEY_COPY = "Fixes that need no AI still appear.";

/** One plain message per `?q=` result code from the queue actions. */
/** Shown when an approval was refused because the item is not what the page showed any more. */
export const CHANGED_COPY = "This fix changed since you opened the page. Check it and approve again.";

function flash(q: string | undefined, n: string | undefined, changedRaw?: string): { text: string; error?: boolean } | null {
  const count = n !== undefined && /^\d+$/.test(n) ? Number(n) : null;
  const changed = changedRaw !== undefined && /^\d+$/.test(changedRaw) ? Number(changedRaw) : 0;
  const left =
    changed === 0
      ? ""
      : changed === 1
        ? " 1 fix changed since you opened the page, so it is still waiting. Check it and approve again."
        : ` ${changed} fixes changed since you opened the page, so they are still waiting. Check them and approve again.`;
  switch (q) {
    case "applying":
      return { text: "Approved. HUI is applying it to your site." };
    case "approved":
      return { text: "Approved. Make the change on your site, then mark it as done." };
    case "bulk_approved":
      return { text: `${count === 1 ? "Approved 1 change." : `Approved ${count ?? 0} changes.`}${left}`, ...(changed > 0 ? { error: true } : {}) };
    case "changed":
      return { text: CHANGED_COPY, error: true };
    case "not_started":
      return {
        text:
          count === null
            ? "HUI couldn't start applying this, so it is back in the queue. Try again."
            : `Approved ${count}. HUI couldn't start applying the rest, so they are back in the queue. Try again.${left}`,
        error: true,
      };
    case "rejected":
      return { text: "Rejected." };
    case "done":
      return { text: "Marked as done." };
    case "refreshed":
      return { text: "Refreshed with the value on your site now. It is back in the queue." };
    case "live":
      return { text: "This change is already live on your site." };
    case "undoing":
      return { text: "Undoing. HUI is putting back the earlier value." };
    case "unreadable":
      return { text: "HUI couldn't read the value on your site, so nothing changed. Try again later.", error: true };
    case "too_long":
      return { text: "Your version is longer than this field takes, so nothing was saved.", error: true };
    case "invalid":
      return { text: "HUI couldn't use your version, so nothing was saved.", error: true };
    case "unchanged":
      return { text: "Your version is the same as what is on your site now, so nothing was saved.", error: true };
    case "not_allowed":
      return { text: "That change can't be made any more. Its state changed; the list below is up to date.", error: true };
    case "proposing":
      return { text: "HUI is proposing fixes. They appear here in a few minutes." };
    case "propose_recent":
      return { text: "HUI proposed fixes less than an hour ago. You can ask again later.", error: true };
    case "propose_no_run":
      return { text: "HUI can propose fixes after your first daily check or audit.", error: true };
    case "paused":
      return { text: `${PAUSED_SITE_LABEL}. HUI doesn't propose or apply fixes on this site until your plan allows it again.`, error: true };
    case "propose_not_started":
      return { text: "HUI couldn't start proposing fixes. Try again.", error: true };
    default:
      return null;
  }
}

export async function QueueContent({ params, searchParams }: { params: Promise<{ siteId: string }>; searchParams: Promise<Query> }) {
  const [{ siteId }, query] = await Promise.all([params, searchParams]);
  return (
    <GatedTab params={params} slug="queue" title="Review queue">
      <QueueBody siteId={siteId} query={query} />
    </GatedTab>
  );
}

function href(siteId: string, f: { type?: string; status?: string; page?: number }): string {
  const p = new URLSearchParams();
  if (f.type) p.set("type", f.type);
  if (f.status) p.set("status", f.status);
  if (f.page && f.page > 1) p.set("page", String(f.page));
  const s = p.toString();
  return `/sites/${siteId}/queue${s ? `?${s}` : ""}`;
}

const CHIP =
  "inline-flex h-7 items-center rounded-full border px-3 text-xs font-medium tabular-nums transition-colors duration-150 border-ink-600 text-fog-400 hover:border-ink-500 hover:text-fog-100 aria-[current=page]:border-accent-500/30 aria-[current=page]:bg-accent-500/10 aria-[current=page]:text-accent-300";

function Filters({ siteId, view }: { siteId: string; view: QueueView }) {
  const { type, status } = view.filters;
  const all = CHANGE_STATUSES.reduce((sum, s) => sum + view.statusCounts[s], 0);
  return (
    <div className="space-y-2.5">
      <nav aria-label="Filter by status" className="flex flex-wrap gap-2">
        <Link href={href(siteId, { type })} aria-current={!status ? "page" : undefined} className={CHIP}>
          All ({all})
        </Link>
        {CHANGE_STATUSES.filter((s) => view.statusCounts[s] > 0 || s === status).map((s) => (
          <Link key={s} href={href(siteId, { type, status: s })} aria-current={status === s ? "page" : undefined} className={CHIP}>
            {STATUS_LABEL[s]} ({view.statusCounts[s]})
          </Link>
        ))}
      </nav>
      {view.typeCounts.length > 0 ? (
        <nav aria-label="Filter by type" className="flex flex-wrap gap-2">
          <Link href={href(siteId, { status })} aria-current={!type ? "page" : undefined} className={CHIP}>
            All types
          </Link>
          {view.typeCounts.map((t) => (
            <Link key={t.type} href={href(siteId, { type: t.type, status })} aria-current={type === t.type ? "page" : undefined} className={CHIP}>
              {t.label} ({t.count})
            </Link>
          ))}
        </nav>
      ) : null}
    </div>
  );
}

/**
 * The plan step for items that failed for want of a plan billed through Shopify, from the account's
 * plan now (an item's message can be older than it): a card plan is moved, with its tier and
 * interval preselected, as on the connection card; with no plan at all, HUI's picker. Null when HUI
 * may already change the store (a Shopify plan, or a beta owner: Refresh is enough) and without a linked store.
 */
async function storePlanLink(siteId: string): Promise<{ href: string; label: string } | null> {
  const summary = await getConnectionSummary(db, siteId);
  if (summary?.platform !== "shopify" || summary.status === "disconnected") return null;
  const { state, tier, interval } = summary.plan;
  if (state === "move_from_stripe" && tier && interval) return { href: movePlanHref(tier, interval), label: MOVE_PLAN_LABEL };
  return state === "none" ? { href: PLAN_PICKER_PATH, label: PLAN_LINK_LABEL.choose } : null;
}

async function QueueBody({ siteId, query }: { siteId: string; query: Query }) {
  const filters = parseQueueFilters(query);
  // GatedTab already checked; this resolves the owner (whose account holds the AI key) and the site again.
  const { user, site } = await requireSiteContext(siteId, `/sites/${siteId}/queue`);
  const [view, credential] = await Promise.all([buildQueueView(db, siteId, filters), getActiveKey(db, user.id, siteId)]);
  const planLink = view.items.some((i) => i.planNeeded) ? await storePlanLink(siteId) : null;
  // The no-key notice and the estimate both come from this one credential summary.
  const propose = await buildProposeState(db, siteId, credential, site.url, new Date());
  const message = flash(typeof query.q === "string" ? query.q : undefined, typeof query.n === "string" ? query.n : undefined, typeof query.changed === "string" ? query.changed : undefined);
  const itemFilters = view.filters;
  const bulk = view.pendingByType.filter((p) => p.bulk && p.count > 1);
  const filtered = Boolean(view.filters.type || view.filters.status);

  return (
    <div className="space-y-5">
      {message ? (
        <Notice role={message.error ? "alert" : "status"} tone={message.error ? "danger" : "success"}>
          {message.text}
        </Notice>
      ) : null}

      {!credential ? (
        <p className="flex flex-wrap items-baseline gap-x-1 rounded-xl border border-ink-700 bg-ink-900 px-4 py-3 text-sm text-fog-400">
          <Link href="/account/ai" className={TEXT_LINK}>
            Add your AI key to get written fixes (titles, descriptions, alt text, FAQs, links).
          </Link>{" "}
          {NO_KEY_COPY}
        </p>
      ) : credential.source === "house" ? (
        <HouseKeyNotice />
      ) : null}

      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        {view.total > 0 || filtered ? <Filters siteId={siteId} view={view} /> : <span />}
        <div className="shrink-0">
          <ProposeButton siteId={siteId} state={propose} />
        </div>
      </div>

      {view.statusCounts.pending === 0 && !filtered ? (
        <EmptyState icon={Inbox} title="All caught up">{EMPTY_COPY}</EmptyState>
      ) : null}

      {bulk.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[13px] text-fog-400">Approve in bulk:</span>
          {bulk.map((b) => (
            <form key={b.type} action={bulkApproveType.bind(null, siteId, b.type, b.seen, itemFilters)}>
              <Button type="submit" size="sm" variant="outline">
                {`Approve all ${b.count} ${b.label}`}
              </Button>
            </form>
          ))}
        </div>
      ) : null}

      {view.items.length > 0 ? (
        <ul className="space-y-4">
          {view.items.map((item) => (
            <QueueItem key={item.id} siteId={siteId} item={item} filters={itemFilters} planLink={planLink} />
          ))}
        </ul>
      ) : filtered ? (
        <EmptyState title="Nothing matches these filters." />
      ) : null}

      {view.pageCount > 1 ? (
        <nav aria-label="Pages" className="flex items-center justify-center gap-4 pt-2 text-sm">
          {view.page > 1 ? (
            <Link href={href(siteId, { ...view.filters, page: view.page - 1 })} className={TEXT_LINK}>
              Newer
            </Link>
          ) : null}
          <span className="tabular-nums text-fog-400">
            Page {view.page} of {view.pageCount}
          </span>
          {view.page < view.pageCount ? (
            <Link href={href(siteId, { ...view.filters, page: view.page + 1 })} className={TEXT_LINK}>
              Older
            </Link>
          ) : null}
        </nav>
      ) : null}
    </div>
  );
}
