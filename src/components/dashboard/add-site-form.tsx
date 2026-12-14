import Link from "next/link";
import type { ReactNode } from "react";
import { addSite } from "@/app/dashboard/actions";
import { Button } from "@/components/ui/button";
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
      <form action={addSite} className="mt-4 space-y-3 rounded-xl border bg-card px-5 py-4 short:mt-3 tiny:py-3">
        <label htmlFor="add-site-url" className="block text-sm font-medium">Add a site</label>
        <div className="flex flex-col gap-2 sm:flex-row">
          <input
            id="add-site-url"
            name="url"
            type="text"
            inputMode="url"
            autoComplete="url"
            required
            placeholder="yourdomain.com"
            className="h-10 flex-1 rounded-lg border bg-background px-3 text-sm"
          />
          <Button type="submit">Audit this site</Button>
        </div>
        {n && !confirming ? (
          <p role="alert" className="text-sm">{notice(n)}</p>
        ) : null}
      </form>
      {confirming ? (
        <form action={addSite} className="mt-3 flex flex-col gap-3 rounded-xl border bg-card px-5 py-4 sm:flex-row sm:items-center">
          <input type="hidden" name="url" value={n.url} />
          <input type="hidden" name="confirmExtraSite" value="1" />
          <p role="alert" className="flex-1 text-sm">{CONFIRM_EXTRA_SITE_COPY}</p>
          <Button type="submit">Add it</Button>
        </form>
      ) : null}
    </>
  );
}
