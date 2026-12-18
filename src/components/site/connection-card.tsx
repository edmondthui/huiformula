import Link from "next/link";
import { PLAN_PICKER_PATH } from "@/lib/billing/plan-links";
import { checkShopifyAction, disconnectShopifyAction, disconnectWp } from "@/app/(app)/sites/[siteId]/settings/actions";
import { Button, buttonVariants } from "@/components/ui/button";
import { PLANS, type PlanId } from "@/lib/billing/plans";
import { PLUGIN_MISSING_MESSAGE, type ConnectionSummary, type ShopifySummary, type WordPressSummary } from "@/lib/connectors/connections";
import { connectionStoppedMessage } from "@/lib/connectors/platform-copy";
import type { SeoPlugin } from "@/lib/connectors/wordpress";
import { CHANGE_TYPE_LABEL, CHANGE_TYPES, SITE_WIDE, type ChangeType } from "@/lib/queue/types";
import { ConnectWpForm } from "./connect-wp-form";
import {
  MOVE_PLAN_LABEL,
  movePlanHref,
  SHOPIFY_NO_PLAN,
  SHOPIFY_TEST_CHARGE,
  shopifyMovePlan,
  shopifyPlanBilling,
  shopifyPlanCovered,
} from "./shopify-plan";
import { StorefrontPasswordForm } from "./storefront-password-form";

export const MANUAL_COPY = "HUI shows each fix for you to copy into your site.";
/** Shown when the connected user can't change site settings (no site-wide type is available). */
export const NOT_ADMIN_NOTE =
  "This WordPress user isn't an Administrator, so HUI can't change the tagline, robots.txt, llms.txt or title templates. Connect an Administrator account to let HUI change them.";
/**
 * Shown when the connected user can manage options (an Administrator). Allowed, but a dedicated
 * Editor-role user limits what a leaked Application Password could do.
 */
export const ADMIN_USER_NOTE =
  "This WordPress user is an Administrator. For least privilege, consider connecting a dedicated Editor-role user for HUI instead; HUI then can't change the tagline, robots.txt, llms.txt or title templates.";
export const PLUGIN_ZIP = "/downloads/hui-connector.zip";

/**
 * Types listed under "Whole site": `SITE_WIDE`, plus `redirect`, whose target is the site
 * (`siteTarget()` with a `fromPath`) rather than one post or page.
 */
export const WHOLE_SITE_TYPES: ChangeType[] = [...SITE_WIDE, "redirect"];

export const SHOPIFY_INSTALL_COPY =
  "Run a Shopify store? Install HUI from the Shopify App Store. Shopify asks you to approve it, then brings you back here. Nothing changes in your store until you approve it.";
export const SHOPIFY_NOT_LISTED_COPY = "HUI for Shopify isn't in the Shopify App Store yet.";
/** The Disconnect note of a store that doesn't carry the account's plan (covered, card-billed, or no plan). */
export const SHOPIFY_DISCONNECT_NOTE = "Disconnecting this store stops HUI from applying fixes to it. Your plan is not affected.";
/** The billing store's Disconnect note: what disconnecting and removing the app each do to the account's plan. */
export const SHOPIFY_BILLING_DISCONNECT_NOTE =
  "This store carries your HUI plan. Disconnecting it ends the plan for your other sites until you connect it again. To stop paying, cancel the plan on the Billing page. If you remove HUI from the store in Shopify, your plan stays until the end of the cycle you paid for.";
/** The billing store's note while a downgrade waits: the paid tier outlives a disconnect, the lower plan after it does not. */
export const shopifyWaitingDisconnectNote = (tier: PlanId, until: Date) =>
  `This store carries your HUI plan. If you disconnect it, your ${PLANS[tier].name} plan still runs until ${formatDay(until)}. After that your other sites have no plan from this store until you connect it again. To stop paying, cancel the plan on the Billing page. If you remove HUI from the store in Shopify, your plan stays until the end of the cycle you paid for.`;
const formatDay = (d: Date) => d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });

/** A development store whose test charge is the account's plan: it covers this store only and no time of it was paid for. */
export const SHOPIFY_TEST_DISCONNECT_NOTE = "Your HUI plan is this store's test charge. If you disconnect the store or remove HUI from it, the plan ends.";

/** The Disconnect note that is true for this store's part in the account's plan. */
function shopifyDisconnectNote(plan: ShopifySummary["plan"]): string {
  if (plan.state !== "billing" || plan.paidTimeOnly || plan.besidePlan) return SHOPIFY_DISCONNECT_NOTE;
  if (plan.test) return SHOPIFY_TEST_DISCONNECT_NOTE;
  return plan.paidUntil && plan.tier ? shopifyWaitingDisconnectNote(plan.tier, plan.paidUntil) : SHOPIFY_BILLING_DISCONNECT_NOTE;
}
/** What a Shopify connection's one-click types apply to, as the card groups them. */
const SHOPIFY_GROUPS = ["Products", "Collections", "Pages", "Blog posts"] as const;

/** The public App Store listing (`SHOPIFY_APP_LISTING_URL`); null when unset or not an https address. */
function shopifyListingUrl(): string | null {
  const raw = process.env.SHOPIFY_APP_LISTING_URL?.trim();
  if (!raw) return null;
  try {
    return new URL(raw).protocol === "https:" ? raw : null;
  } catch {
    return null;
  }
}

const SEO_PLUGIN_LABEL: Record<SeoPlugin, string> = {
  yoast: "Yoast SEO",
  rankmath: "Rank Math",
  aioseo: "All in One SEO",
  none: "None found",
};

const ordered = (types: ChangeType[]) => CHANGE_TYPES.filter((t) => types.includes(t));

function formatDate(d: Date | null): string {
  return d ? d.toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }) + " UTC" : "Not yet";
}

/** What the owner should know or do next about an active connection. */
export function connectionNotes(s: WordPressSummary): string[] {
  const notes: string[] = [];
  if (!s.pluginInstalled) notes.push(PLUGIN_MISSING_MESSAGE);
  else if (s.note) notes.push(s.note);
  // Site-wide types (the tagline needs only manage_options) are only granted to an Administrator.
  if (!s.capabilities.some((t) => SITE_WIDE.includes(t))) notes.push(NOT_ADMIN_NOTE);
  else notes.push(ADMIN_USER_NOTE);
  return notes;
}

function PluginDownload() {
  return (
    <p className="text-sm text-fog-400">
      For SEO titles, descriptions, canonicals, search visibility, structured data, redirects, URL changes, robots.txt, llms.txt and title
      templates, install the{" "}
      <a href={PLUGIN_ZIP} className="font-medium text-accent-400 underline-offset-4 hover:underline" download>
        HUI Connector plugin (.zip)
      </a>{" "}
      in WordPress under Plugins → Add New → Upload Plugin.
    </p>
  );
}

function TypeList({ label, types }: { label: string; types: ChangeType[] }) {
  if (types.length === 0) return null;
  return (
    <div className="space-y-1">
      <h4 className="text-xs font-medium text-fog-400">{label}</h4>
      <ul aria-label={label} className="flex flex-wrap gap-1.5">
        {types.map((t) => (
          <li key={t} className="rounded-full border border-ink-600 bg-ink-800 px-2.5 py-0.5 text-xs text-fog-200">{CHANGE_TYPE_LABEL[t]}</li>
        ))}
      </ul>
    </div>
  );
}

/**
 * How to connect a Shopify store: from the Shopify App Store only (install starts in Shopify, and
 * HUI never asks for a store address).
 */
function ShopifyInstall() {
  const listing = shopifyListingUrl();
  return (
    <div className="space-y-3 border-t border-ink-700/80 pt-5">
      <h3 className="text-sm font-semibold text-fog-100">Connect Shopify</h3>
      {listing ? (
        <>
          <p className="text-sm text-fog-300">{SHOPIFY_INSTALL_COPY}</p>
          <a href={listing} className={buttonVariants({ variant: "outline" })}>Install HUI from the Shopify App Store</a>
        </>
      ) : (
        <p className="text-sm text-fog-400">{SHOPIFY_NOT_LISTED_COPY}</p>
      )}
    </div>
  );
}

function StatusLine({ ok }: { ok: boolean }) {
  return ok ? (
    <span className="inline-flex items-center gap-1.5 text-emerald-300"><span aria-hidden className="size-1.5 rounded-full bg-emerald-400" />Connected</span>
  ) : (
    <span className="inline-flex items-center gap-1.5 text-rose-300"><span aria-hidden className="size-1.5 rounded-full bg-rose-400" />Not working</span>
  );
}

/** The account's plan as this store sees it, and the one plan button (always to HUI's picker). */
function ShopifyPlanBlock({ plan }: { plan: ShopifySummary["plan"] }) {
  const button = (href: string, label: string) => (
    <Link href={href} className={buttonVariants({ variant: "outline", size: "sm" })}>{label}</Link>
  );
  // The test-charge marker is about this store's own charge: only the billing store shows it.
  const testNote = plan.test ? <p className="text-sm text-fog-400">{SHOPIFY_TEST_CHARGE}</p> : null;
  if (plan.state === "billing" && plan.tier) {
    return (
      <div className="flex flex-wrap items-center gap-3">
        <p className="text-sm text-fog-200">{shopifyPlanBilling(plan.tier)}</p>
        {testNote}
        {/* Beside another Shopify store's plan the picker changes that store's charge, not this one. */}
        {plan.besidePlan === "shopify" ? null : button(plan.besidePlan && plan.interval ? movePlanHref(plan.tier, plan.interval) : PLAN_PICKER_PATH, "Change plan")}
      </div>
    );
  }
  if (plan.state === "covered" && plan.tier) {
    return (
      <div className="flex flex-wrap items-center gap-3">
        <p className="text-sm text-fog-200">{shopifyPlanCovered(plan.tier, plan.billingShopName ?? "another store")}</p>
      </div>
    );
  }
  if (plan.state === "move_from_stripe" && plan.tier) {
    return (
      <div className="flex flex-wrap items-center gap-3">
        <p role="status" className="rounded-xl border border-amber-400/25 bg-amber-400/[0.07] px-4 py-3 text-sm text-fog-200">{shopifyMovePlan(plan.tier)}</p>
        {button(plan.interval ? movePlanHref(plan.tier, plan.interval) : PLAN_PICKER_PATH, MOVE_PLAN_LABEL)}
      </div>
    );
  }
  if (plan.state === "not_needed") return null;
  return (
    <div className="flex flex-wrap items-center gap-3">
      <p role="status" className="rounded-xl border border-amber-400/25 bg-amber-400/[0.07] px-4 py-3 text-sm text-fog-200">{SHOPIFY_NO_PLAN}</p>
      {button(PLAN_PICKER_PATH, "Choose a plan")}
    </div>
  );
}

/** A live Shopify link (working or broken). Takes only the secret-free summary. */
function ShopifyConnected({ siteId, live }: { siteId: string; live: ShopifySummary }) {
  const types = ordered(live.capabilities);
  return (
    <div className="space-y-5 rounded-2xl border border-ink-700 bg-ink-900 px-5 py-5">
      <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm [&_dd]:text-fog-100">
        <dt className="text-fog-400">Status</dt>
        <dd><StatusLine ok={live.status === "active"} /></dd>
        <dt className="text-fog-400">Shopify store</dt>
        <dd>{live.shopName ?? live.shopDomain}</dd>
        <dt className="text-fog-400">Store address</dt>
        <dd className="break-all font-mono">{live.shopDomain}</dd>
        <dt className="text-fog-400">Last checked</dt>
        <dd>{formatDate(live.lastCheckedAt)}</dd>
      </dl>
      <ShopifyPlanBlock plan={live.plan} />
      {live.status === "error" ? (
        <p role="alert" className="text-sm text-rose-300">{live.lastError ?? connectionStoppedMessage("shopify")}</p>
      ) : (
        <div className="space-y-3">
          <h3 className="text-sm font-semibold text-fog-100">One-click fixes</h3>
          {types.length === 0 ? (
            <p className="text-sm text-fog-400">{MANUAL_COPY}</p>
          ) : (
            SHOPIFY_GROUPS.map((g) => <TypeList key={g} label={g} types={types} />)
          )}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {live.status === "active" ? (
          <form action={checkShopifyAction.bind(null, siteId)}>
            <Button type="submit" variant="outline" size="sm">Check now</Button>
          </form>
        ) : null}
        <form action={disconnectShopifyAction.bind(null, siteId)}>
          <Button type="submit" variant="outline" size="sm">Disconnect</Button>
        </form>
      </div>
      <p className="text-sm text-fog-400">{shopifyDisconnectNote(live.plan)}</p>
      <StorefrontPasswordForm siteId={siteId} saved={live.storefrontPasswordSaved === true} />
    </div>
  );
}

function DisconnectForm({ siteId }: { siteId: string }) {
  return (
    <form action={disconnectWp.bind(null, siteId)}>
      <Button type="submit" variant="outline" size="sm">Disconnect</Button>
    </form>
  );
}

/**
 * Settings → Connection. Takes only the secret-free `ConnectionSummary`. No live connection
 * (manual, or disconnected): the WordPress form and the Shopify install block, with the reason a
 * store link was cut. Connected: what the connection can do. Broken: the error, a way back, and
 * Disconnect. A live Shopify link never shows the WordPress form.
 */
export function ConnectionCard({ siteId, siteUrl, summary }: { siteId: string; siteUrl: string; summary: ConnectionSummary | null }) {
  if (summary?.platform === "shopify" && summary.status !== "disconnected") return <ShopifyConnected siteId={siteId} live={summary} />;
  const wp = summary?.platform === "wordpress" ? summary : null;
  const live = wp && wp.status !== "disconnected" ? wp : null;

  if (!live) {
    const cut = summary?.platform === "shopify" ? summary : null;
    return (
      <div className="space-y-5 rounded-2xl border border-ink-700 bg-ink-900 px-5 py-5">
        {cut ? (
          <p role="status" className="rounded-xl border border-amber-400/25 bg-amber-400/[0.07] px-4 py-3 text-sm text-fog-200">
            {cut.lastError ?? `Shopify store ${cut.shopDomain} is disconnected.`}
          </p>
        ) : null}
        <p className="text-sm">{MANUAL_COPY}</p>
        <h3 className="text-sm font-semibold text-fog-100">Connect WordPress</h3>
        <ConnectWpForm siteId={siteId} defaultUrl={wp?.wpUrl ?? siteUrl} defaultUser={wp?.wpUser ?? ""} />
        <PluginDownload />
        <ShopifyInstall />
      </div>
    );
  }

  if (live.status === "error") {
    return (
      <div className="space-y-5 rounded-2xl border border-ink-700 bg-ink-900 px-5 py-5">
        <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm [&_dd]:text-fog-100">
          <dt className="text-fog-400">Status</dt>
          <dd><span className="inline-flex items-center gap-1.5 text-rose-300"><span aria-hidden className="size-1.5 rounded-full bg-rose-400" />Not working</span></dd>
          <dt className="text-fog-400">WordPress user</dt>
          <dd>{live.wpUser}</dd>
        </dl>
        <p role="alert" className="text-sm text-rose-300">{live.lastError ?? "The WordPress connection stopped working."}</p>
        <p className="text-sm text-fog-400">{MANUAL_COPY} Connect again to let HUI apply fixes.</p>
        <ConnectWpForm siteId={siteId} defaultUrl={live.wpUrl} defaultUser={live.wpUser} />
        <DisconnectForm siteId={siteId} />
      </div>
    );
  }

  const types = ordered(live.capabilities);
  const pages = types.filter((t) => !WHOLE_SITE_TYPES.includes(t));
  const wholeSite = types.filter((t) => WHOLE_SITE_TYPES.includes(t));
  const notes = connectionNotes(live);

  return (
    <div className="space-y-5 rounded-2xl border border-ink-700 bg-ink-900 px-5 py-5">
      <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm [&_dd]:text-fog-100">
        <dt className="text-fog-400">Status</dt>
        <dd><span className="inline-flex items-center gap-1.5 text-emerald-300"><span aria-hidden className="size-1.5 rounded-full bg-emerald-400" />Connected</span></dd>
        <dt className="text-fog-400">WordPress user</dt>
        <dd>{live.wpUser}</dd>
        <dt className="text-fog-400">SEO plugin</dt>
        <dd>{live.seoPlugin ? SEO_PLUGIN_LABEL[live.seoPlugin] : "Unknown"}</dd>
        <dt className="text-fog-400">HUI Connector plugin</dt>
        <dd>{live.pluginVersion ?? "Not installed"}</dd>
        <dt className="text-fog-400">Last checked</dt>
        <dd>{formatDate(live.lastCheckedAt)}</dd>
      </dl>
      {notes.map((n) => (
        <p key={n} className="rounded-xl border border-amber-400/25 bg-amber-400/[0.07] px-4 py-3 text-sm text-fog-200">{n}</p>
      ))}
      {!live.pluginInstalled || live.note ? <PluginDownload /> : null}
      <div className="space-y-3">
        <h3 className="text-sm font-semibold text-fog-100">One-click fixes</h3>
        {types.length === 0 ? (
          <p className="text-sm text-fog-400">{MANUAL_COPY}</p>
        ) : (
          <>
            <TypeList label="Pages" types={pages} />
            <TypeList label="Whole site" types={wholeSite} />
          </>
        )}
      </div>
      <DisconnectForm siteId={siteId} />
    </div>
  );
}
