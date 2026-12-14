import { getPaidState } from "@/lib/billing/entitlement";
import { db } from "@/lib/db/client";
import { requireSiteContext } from "@/lib/dashboard/site-context";
import { LockedTab } from "./locked-tab";

/** A paid-plan tab: owner check, then the locked copy for accounts without paid access, else `children` under the heading. */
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
  const { paid, inactive } = await getPaidState(db, user);
  if (!paid) return <LockedTab title={title} inactive={inactive} />;
  return (
    <section className="space-y-2">
      <h2 className="font-heading text-xl font-semibold">{title}</h2>
      {children}
    </section>
  );
}

export function ComingNext({ children }: { children: string }) {
  return <p className="rounded-xl border bg-card px-5 py-4 text-sm text-muted-foreground">{children}</p>;
}
