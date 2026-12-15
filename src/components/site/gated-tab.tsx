import { Sparkles } from "lucide-react";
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
    <section className="space-y-4">
      <h2 className="sr-only">{title}</h2>
      {children}
    </section>
  );
}

export function ComingNext({ children }: { children: string }) {
  return (
    <div className="flex items-start gap-3 rounded-2xl border border-dashed border-ink-600 px-5 py-8 text-sm text-fog-400">
      <Sparkles aria-hidden className="mt-0.5 size-4 shrink-0 text-accent-400" />
      <p>{children}</p>
    </div>
  );
}
