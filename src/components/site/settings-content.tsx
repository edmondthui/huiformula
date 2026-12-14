import { notFound } from "next/navigation";
import { GscCard, parseGscFlash } from "@/components/site/gsc-card";
import { requireSiteContext } from "@/lib/dashboard/site-context";
import { buildSiteView } from "@/lib/daily/view";
import { getAccountEntitlement, hasPaidAccess } from "@/lib/billing/entitlement";
import { db } from "@/lib/db/client";
import { listVerifiedProperties } from "@/lib/gsc/properties";
import { selectGscProperty } from "@/app/sites/[siteId]/actions";

export async function SettingsContent({
  params,
  searchParams,
}: {
  params: Promise<{ siteId: string }>;
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const [{ siteId }, query] = await Promise.all([params, searchParams]);
  const { user, site } = await requireSiteContext(siteId, `/sites/${siteId}/settings`);
  const view = await buildSiteView(db, siteId, user.id, new Date(), user.email, hasPaidAccess(await getAccountEntitlement(db, user)));
  if (!view) notFound();

  let properties: string[] | null = null;
  let propertiesFailed = false;
  if (view.gsc.state === "pick_property") {
    try {
      properties = await listVerifiedProperties(db, siteId, user.id);
    } catch {
      propertiesFailed = true;
    }
  }

  return (
    <div className="space-y-6">
      <section className="space-y-1">
        <h2 className="font-heading text-xl font-semibold">Site</h2>
        <p className="break-all text-sm text-muted-foreground">{site.url}</p>
      </section>
      <GscCard
        siteId={siteId}
        domain={view.domain}
        gsc={view.gsc}
        flash={parseGscFlash(query.gsc)}
        properties={properties}
        propertiesFailed={propertiesFailed}
        pickAction={selectGscProperty}
      />
    </div>
  );
}
