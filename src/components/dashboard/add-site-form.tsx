"use client";

import { cn } from "cn";
import { Globe } from "lucide-react";
import Link from "next/link";
import { useActionState, useState, type ReactNode } from "react";
import { addSite, type AddSiteState } from "@/app/(app)/dashboard/actions";
import { Button } from "@/components/ui/button";
import { INPUT, PANEL } from "@/components/app/ui";
import { billingHref, PLAN_LINK_LABEL } from "@/lib/billing/plan-links";
import { PLANS } from "@/lib/billing/plans";
import type { AddSiteNotice, AddSiteReason } from "@/lib/dashboard/add-site";

export type { AddSiteNotice, AddSiteReason };

export const CONFIRM_EXTRA_SITE_COPY = "Adding this site costs $19/mo ($190/yr on annual), prorated. Add it?";

const linkClass = "font-medium underline underline-offset-4";

const SUPPORT_EMAIL = "hello@huiformula.com";
const AGENCY_SITES = PLANS.agency.includedSites;
const TEST_CHARGE_SITE_LIMIT = "Your plan is a test charge on a development store, so it covers that store only. Choose a paid plan to add other sites.";

/**
 * At the plan's site limit. Billed through Shopify, a limit of Agency's included sites can only be
 * Agency (Starter and Pro are lower; Stripe Agency is unlimited even in the tie with Shopify), which
 * has no larger plan to move to: pause, remove, or ask. Otherwise an upgrade: HUI's plan picker on
 * the Shopify route, else the Billing page (a card plan is changed there). A test charge has no
 * larger plan either: every tier of it covers its own store only.
 */
function siteLimitNotice({ limit, billedBy, testCharge, destination }: Exclude<AddSiteNotice, { reason: "no_plan" }>): ReactNode {
  if (testCharge) return TEST_CHARGE_SITE_LIMIT;
  if (billedBy === "shopify" && limit === AGENCY_SITES) {
    return (
      <>
        Your Agency plan is billed through Shopify and covers {AGENCY_SITES} sites. Pause or remove a site to add another. Need more
        than {AGENCY_SITES}? Email <a href={`mailto:${SUPPORT_EMAIL}`} className={linkClass}>{SUPPORT_EMAIL}</a>.
      </>
    );
  }
  return (
    <>
      {limit ? `Your plan includes ${limit} ${limit === 1 ? "site" : "sites"}. ` : "You've reached your plan's site limit. "}
      <Link href={billingHref(destination)} className={linkClass}>{PLAN_LINK_LABEL.upgrade}</Link>.
    </>
  );
}

function notice(n: AddSiteNotice): ReactNode {
  if (n.reason === "no_plan") {
    return <>Adding sites needs a plan. <Link href={n.destination.href} className={linkClass}>{PLAN_LINK_LABEL.choose}</Link>.</>;
  }
  switch (n.reason) {
    case "email_unverified":
      return "Verify your email before adding a site.";
    case "invalid_url":
      return "That doesn't look like a website address. Try something like yourdomain.com.";
    case "site_limit":
      return siteLimitNotice(n);
    case "already_added":
      return n.siteId ? <>You already added this site. <Link href={`/sites/${n.siteId}`} className={linkClass}>Open it</Link>.</> : "You already added this site.";
    case "confirm_extra_site":
      // Only reached without a url: the confirm form needs one, so ask for it again.
      return `${CONFIRM_EXTRA_SITE_COPY} Enter the site again to confirm.`;
  }
}

function Spinner() {
  return <span aria-hidden className="inline-block size-3.5 animate-spin rounded-full border-2 border-current border-r-transparent" />;
}

/**
 * The add-site form, inline (first site) or inside AddSiteButton's dialog. A refused add comes
 * back as action state and shows under the field; the typed address is kept (controlled input)
 * so it can be fixed in place. A started add opens the audit inside the new site's workspace.
 * After `confirm_extra_site` a second form resubmits the same url with `confirmExtraSite=1`.
 * `fieldId` keeps the label/input pairing unique when several are mounted.
 */
export function AddSiteForm({ fieldId = "add-site-url", autoFocus = false }: { fieldId?: string; autoFocus?: boolean }) {
  const [state, action, pending] = useActionState<AddSiteState, FormData>(addSite, {});
  const [url, setUrl] = useState("");
  const n = state.notice;
  const confirmUrl = n?.reason === "confirm_extra_site" ? n.url : undefined;
  const confirming = !!confirmUrl;
  const hintId = `${fieldId}-hint`;
  return (
    <>
      <form action={action} aria-busy={pending} className={cn(PANEL, "space-y-4 px-5 py-5")}>
        <div className="space-y-1 pr-8">
          <label htmlFor={fieldId} className="block text-base font-semibold text-fog-100">Add a site</label>
          <p id={hintId} className="text-[13px] text-fog-400">
            Enter its address. HUI runs a full audit right away, then keeps it in shape with a daily loop.
          </p>
        </div>
        <div className="flex flex-col gap-2 sm:flex-row">
          <div className="relative flex-1">
            <Globe aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-fog-500" />
            <input
              id={fieldId}
              name="url"
              type="text"
              inputMode="url"
              autoComplete="url"
              autoCapitalize="none"
              spellCheck={false}
              required
              autoFocus={autoFocus}
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              readOnly={pending}
              placeholder="yourdomain.com"
              aria-describedby={hintId}
              aria-invalid={n && !confirming ? true : undefined}
              className={cn(INPUT, "h-10 w-full pl-9")}
            />
          </div>
          <Button type="submit" size="nav" className="h-10 min-w-36" disabled={pending}>
            {pending ? (
              <>
                <Spinner />
                Starting audit…
              </>
            ) : (
              "Add and audit"
            )}
          </Button>
        </div>
        {n && !confirming && !pending ? (
          <p role="alert" className="text-sm text-amber-300 [&_a]:text-fog-100">{notice(n)}</p>
        ) : null}
      </form>
      {confirming ? (
        <form action={action} className={cn(PANEL, "mt-3 flex flex-col gap-3 border-accent-500/25 px-5 py-4 sm:flex-row sm:items-center")}>
          <input type="hidden" name="url" value={confirmUrl} />
          <input type="hidden" name="confirmExtraSite" value="1" />
          <p role="alert" className="flex-1 text-sm text-fog-200">{CONFIRM_EXTRA_SITE_COPY}</p>
          <Button type="submit" size="nav" disabled={pending}>{pending ? "Adding…" : "Add it"}</Button>
        </form>
      ) : null}
    </>
  );
}
