import { cn } from "cn";
import { Globe } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { addSite } from "@/app/(app)/dashboard/actions";
import { Button } from "@/components/ui/button";
import { INPUT, PANEL } from "@/components/app/ui";
import type { AddSiteReason } from "@/lib/dashboard/add-site";

export type { AddSiteReason };

/** What the dashboard read from ?add=, ?site=, ?limit= and ?url= after a refused add. */
export type AddSiteNotice = { reason: AddSiteReason; siteId?: string; limit?: number; url?: string };

const REASONS: Record<AddSiteReason, true> = {
  no_plan: true,
  email_unverified: true,
  invalid_url: true,
  site_limit: true,
  already_added: true,
  confirm_extra_site: true,
};

export function isAddSiteReason(v: unknown): v is AddSiteReason {
  return typeof v === "string" && Object.hasOwn(REASONS, v);
}

export const CONFIRM_EXTRA_SITE_COPY = "Adding this site costs $19/mo ($190/yr on annual), prorated. Add it?";

const linkClass = "font-medium underline underline-offset-4";

function notice({ reason, siteId, limit }: AddSiteNotice): ReactNode {
  switch (reason) {
    case "no_plan":
      return <>Adding sites needs a plan. <Link href="/dashboard/billing" className={linkClass}>Choose a plan</Link>.</>;
    case "email_unverified":
      return "Verify your email before adding a site.";
    case "invalid_url":
      return "That doesn't look like a website address.";
    case "site_limit":
      return (
        <>
          {limit ? `Your plan includes ${limit} ${limit === 1 ? "site" : "sites"}. ` : "You've reached your plan's site limit. "}
          <Link href="/dashboard/billing" className={linkClass}>Upgrade to add more</Link>.
        </>
      );
    case "already_added":
      return siteId ? <>You already added this site. <Link href={`/sites/${siteId}`} className={linkClass}>Open it</Link>.</> : "You already added this site.";
    case "confirm_extra_site":
      // Only reached without a url (a stale link): the confirm form needs one, so ask for it again.
      return `${CONFIRM_EXTRA_SITE_COPY} Enter the site again to confirm.`;
  }
}

/**
 * Plain server-action forms (work without JS). After `confirm_extra_site` a second form resubmits
 * the same url with `confirmExtraSite=1`; it is shown only when the url came back with the notice.
 * Without a url (a stale link) the first form shows the price and asks for the site again.
 */
export function AddSiteForm({ notice: n }: { notice?: AddSiteNotice }) {
  const confirming = n?.reason === "confirm_extra_site" && !!n.url;
  return (
    <>
      <form id="add-site" action={addSite} className={cn(PANEL, "scroll-mt-6 space-y-3 px-5 py-5")}>
        <div className="space-y-0.5">
          <label htmlFor="add-site-url" className="block text-[15px] font-semibold text-fog-100">Add a site</label>
          <p className="text-[13px] text-fog-400">HUI audits it straight away, then checks it every day.</p>
        </div>
        <div className="flex flex-col gap-2 sm:flex-row">
          <div className="relative flex-1">
            <Globe aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-fog-500" />
            <input
              id="add-site-url"
              name="url"
              type="text"
              inputMode="url"
              autoComplete="url"
              required
              placeholder="yourdomain.com"
              className={cn(INPUT, "h-10 w-full pl-9")}
            />
          </div>
          <Button type="submit" size="nav" className="h-10">Audit this site</Button>
        </div>
        {n && !confirming ? (
          <p role="alert" className="text-sm text-amber-300 [&_a]:text-fog-100">{notice(n)}</p>
        ) : null}
      </form>
      {confirming ? (
        <form action={addSite} className={cn(PANEL, "mt-3 flex flex-col gap-3 border-accent-500/25 px-5 py-4 sm:flex-row sm:items-center")}>
          <input type="hidden" name="url" value={n.url} />
          <input type="hidden" name="confirmExtraSite" value="1" />
          <p role="alert" className="flex-1 text-sm text-fog-200">{CONFIRM_EXTRA_SITE_COPY}</p>
          <Button type="submit" size="nav">Add it</Button>
        </form>
      ) : null}
    </>
  );
}
