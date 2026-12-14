import { headers } from "next/headers";
import { redirect } from "next/navigation";
import Link from "next/link";
import { AddSiteForm, isAddSiteReason, type AddSiteReason } from "@/components/dashboard/add-site-form";
import { SiteCard } from "@/components/dashboard/site-card";
import { getSessionUser } from "@/lib/auth/auth";
import { isBetaUser } from "@/lib/beta";
import { listSiteCards, type SiteCard as SiteCardData } from "@/lib/dashboard/sites";
import { db } from "@/lib/db/client";

function AiKeyLink() {
  return (
    <p className="text-sm">
      <Link href="/account/ai" className="font-medium underline underline-offset-4">Your AI key</Link>
    </p>
  );
}

export function DashboardView({ cards, beta, add }: { cards: SiteCardData[]; beta: boolean; add?: { reason?: AddSiteReason; siteId?: string } }) {
  if (cards.length === 0) {
    return (
      <section className="rounded-xl border bg-card px-5 py-8">
        <h1 className="font-heading text-2xl font-semibold">Audit your first site</h1>
        <p className="mt-2 text-sm text-muted-foreground">HUI scores your site and shows what to fix first.</p>
        {beta ? (
          <>
            <AddSiteForm reason={add?.reason} siteId={add?.siteId} />
            <AiKeyLink />
          </>
        ) : (
          <Link href="/#audit" className="mt-4 inline-flex h-10 items-center rounded-full bg-cta px-5 text-sm font-semibold text-cta-foreground hover:bg-cta-hover">
            Run a free audit
          </Link>
        )}
      </section>
    );
  }
  return (
    <div className="space-y-6">
      <h1 className="font-heading text-2xl font-semibold">Your sites</h1>
      <ul className="space-y-4">
        {cards.map((c) => (
          <SiteCard key={c.siteId} card={c} />
        ))}
      </ul>
      {beta ? <AddSiteForm reason={add?.reason} siteId={add?.siteId} /> : null}
      {beta ? <AiKeyLink /> : null}
    </div>
  );
}

// Session and DB are request-time data: this runs only under the page's <Suspense>.
export async function DashboardContent({ add }: { add?: { reason?: string; site?: string } } = {}) {
  const user = await getSessionUser(await headers());
  if (!user) redirect(`/sign-in?next=${encodeURIComponent("/dashboard")}`);
  const cards = await listSiteCards(db, user.id, new Date(), isBetaUser(user.email));
  return (
    <DashboardView
      cards={cards}
      beta={isBetaUser(user.email)}
      add={isAddSiteReason(add?.reason) ? { reason: add.reason, siteId: add.site } : undefined}
    />
  );
}
