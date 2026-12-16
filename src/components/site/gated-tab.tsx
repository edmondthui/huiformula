import { getPaidState } from "@/lib/billing/entitlement";
import { db } from "@/lib/db/client";
import { requireSiteContext } from "@/lib/dashboard/site-context";
import { LockedTab } from "./locked-tab";

/** A paid-plan tab: owner check, then the locked copy for a site without paid access (the account's plan, or the store's Shopify plan), else `children` under the heading. */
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
  if (!paid) return <LockedTab title={title} inactive={inactive} />;
  return (
    <section className="space-y-4">
      <h2 className="sr-only">{title}</h2>
      {children}
    </section>
  );
}
