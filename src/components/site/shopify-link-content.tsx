import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { AppPageHeader, PANEL } from "@/components/app/ui";
import { LinkShopifyForm } from "@/components/site/link-shopify-form";
import { getSessionUser } from "@/lib/auth/auth";
import { linkProblem, NO_STORE_PASS_MESSAGE, shopifyLinkedSiteIds, storeFromPass } from "@/lib/connectors/shopify-link";
import { STORE_TAKEN_MESSAGE } from "@/lib/connectors/shopify-installation";
import { SHOPIFY_PASS_COOKIE } from "@/lib/connectors/shopify-oauth";
import { SHOPIFY_LINK_PATH } from "@/lib/connectors/shopify-routes";
import { db } from "@/lib/db/client";

type Query = { [key: string]: string | string[] | undefined };

function Message({ children, tone = "neutral" }: { children: string; tone?: "neutral" | "danger" }) {
  return (
    <p role={tone === "danger" ? "alert" : "status"} className={`${PANEL} px-5 py-5 text-sm ${tone === "danger" ? "text-rose-300" : "text-fog-200"}`}>
      {children}
    </p>
  );
}

/**
 * `/shopify/link`: where Shopify's install sends the merchant. Request-time data (session, the
 * store pass cookie, the database): render only under <Suspense>.
 *
 * A problem flag from the callback shows fixed copy (no sign-in needed to read it). Otherwise the
 * visitor signs in, and the store pass decides everything: no valid pass shows where to start and
 * nothing about any store; a store already linked to this account goes to that site's Settings
 * (through `/api/shopify/link-done`, which clears the pass);
 * one linked to another account is refused; else the form to link it. With no pass,
 * `?plan=checked` (from the welcome link after choosing a plan in Shopify) forwards to the
 * account's Shopify-connected site, or the dashboard when it has none or several.
 */
export async function ShopifyLinkContent({ searchParams }: { searchParams: Promise<Query> }) {
  const query = await searchParams;
  const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  const problem = linkProblem(first(query.problem));
  const planChecked = first(query.plan) === "checked";

  const user = problem ? null : await getSessionUser(await headers());
  if (!problem && !user) redirect(`/sign-in?next=${encodeURIComponent(planChecked ? `${SHOPIFY_LINK_PATH}?plan=checked` : SHOPIFY_LINK_PATH)}`);
  const options = user ? await storeFromPass(db, user.id, (await cookies()).get(SHOPIFY_PASS_COOKIE)?.value) : null;
  // Already linked to this account: via the route that clears the store pass (a page can't), to Settings.
  if (options?.linkedSiteId) redirect(`/api/shopify/link-done?site=${options.linkedSiteId}`);
  // Back from Shopify's plan page (the welcome link): the account's Shopify-connected site, if it has exactly one.
  if (user && !options && planChecked) {
    const linked = await shopifyLinkedSiteIds(db, user.id);
    redirect(linked.length === 1 ? `/sites/${linked[0]}/settings` : "/dashboard");
  }

  let body: React.ReactNode;
  if (problem) body = <Message tone="danger">{problem}</Message>;
  else if (!options) body = <Message>{NO_STORE_PASS_MESSAGE}</Message>;
  else if (options.takenByAnotherAccount) body = <Message tone="danger">{STORE_TAKEN_MESSAGE}</Message>;
  else
    body = (
      <section className={`${PANEL} px-5 py-5`}>
        <LinkShopifyForm
          store={{ name: options.store.name, shopDomain: options.store.shopDomain }}
          sites={options.matchingSites}
          newSiteDomain={options.newSiteDomain}
        />
      </section>
    );

  return (
    <div className="space-y-6">
      <AppPageHeader title="Connect your Shopify store" description="Choose the HUI site for this store. HUI changes nothing in your store until you approve a change." />
      {body}
    </div>
  );
}
