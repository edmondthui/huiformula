import { isBetaUser } from "@/lib/beta";
import { requireSiteContext } from "@/lib/dashboard/site-context";
import { LockedTab } from "./locked-tab";

/** A beta-only tab: owner check, then the locked copy for non-beta users, else `children` under the heading. */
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
  if (!isBetaUser(user.email)) return <LockedTab title={title} />;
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
