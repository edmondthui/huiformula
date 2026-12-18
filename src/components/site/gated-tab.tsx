import { getPaidState } from "@/lib/billing/entitlement";
import { signedInPlanDestination } from "@/lib/billing/plan-destination";
import { liveShopifyDomain } from "@/lib/connectors/connections";
import { db } from "@/lib/db/client";
import { requireSiteContext } from "@/lib/dashboard/site-context";
import { LockedTab } from "./locked-tab";

/**
 * A paid-plan tab: owner check, then the locked copy for a site without paid access (the account's
 * plan, billed by card or through Shopify) with the link to where the account chooses one, else
 * `children` under the heading.
 */
export async function GatedTab({
  params,
  slug,
  title,
  children,
}: {
  params: Promise<{ siteId: string }>;
  slug: string;
  title: string;
  children?: React.ReactNode;
}) {
  const { siteId } = await params;
  const { user } = await requireSiteContext(siteId, `/sites/${siteId}/${slug}`);
  const { paid, inactive } = await getPaidState(db, user, siteId);
  if (!paid) {
    const [shop, destination] = await Promise.all([liveShopifyDomain(db, siteId), signedInPlanDestination(db, user.id)]);
    return <LockedTab title={title} destination={destination} inactive={inactive} store={shop !== null && destination.route === "shopify"} />;
  }
  return (
    <section className="space-y-4">
      <h2 className="sr-only">{title}</h2>
      {children}
    </section>
  );
}
