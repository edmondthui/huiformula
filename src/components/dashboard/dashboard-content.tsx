import { headers } from "next/headers";
import { redirect } from "next/navigation";
import Link from "next/link";
import { AddSiteForm, isAddSiteReason, type AddSiteNotice } from "@/components/dashboard/add-site-form";
import { SiteCard } from "@/components/dashboard/site-card";
import { getSessionUser } from "@/lib/auth/auth";
import { INACTIVE_COPY } from "@/lib/billing/copy";
import { getPaidState } from "@/lib/billing/entitlement";
import { listSiteCards, type SiteCard as SiteCardData } from "@/lib/dashboard/sites";
import { db } from "@/lib/db/client";

function InactiveNotice() {
  return (
    <p className="mt-3 rounded-xl border bg-card px-5 py-4 text-sm text-muted-foreground">
      {INACTIVE_COPY}{" "}
      <Link href="/dashboard/billing" className="font-medium underline underline-offset-2">Reactivate</Link>
    </p>
  );
}

function AiKeyLink() {
  return (
    <p className="text-sm">
      <Link href="/account/ai" className="font-medium underline underline-offset-4">Your AI key</Link>
    </p>
  );
}

export function DashboardView({ cards, paid, inactive = false, add }: { cards: SiteCardData[]; paid: boolean; inactive?: boolean; add?: AddSiteNotice }) {
  if (cards.length === 0) {
    return (
      <section className="rounded-xl border bg-card px-5 py-8 short:py-6 squat:py-6">
        <h1 className="font-heading text-2xl font-semibold">Audit your first site</h1>
        <p className="mt-2 text-sm text-muted-foreground">HUI scores your site and shows what to fix first.</p>
        {inactive ? <InactiveNotice /> : null}
        {paid ? (
          <>
            <AddSiteForm notice={add} />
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
    <div className="space-y-6 short:space-y-4 tiny:space-y-3 squat:space-y-4">
      <h1 className="font-heading text-2xl font-semibold">Your sites</h1>
      {inactive ? <InactiveNotice /> : null}
      <ul className="grid gap-4 md:grid-cols-2 xl:grid-cols-3 short:gap-3 tiny:gap-2 squat:gap-3">
        {cards.map((c) => (
          <SiteCard key={c.siteId} card={c} />
        ))}
      </ul>
      {paid ? <AddSiteForm notice={add} /> : null}
      {paid ? <AiKeyLink /> : null}
    </div>
  );
}

/** The ?add= notice, keeping only well-formed params. */
function parseNotice(add?: { reason?: string; site?: string; limit?: string; url?: string }): AddSiteNotice | undefined {
  if (!isAddSiteReason(add?.reason)) return undefined;
  const limit = add.limit && /^[1-9]\d{0,3}$/.test(add.limit) ? Number(add.limit) : undefined;
  return { reason: add.reason, siteId: add.site, limit, url: add.url || undefined };
}

// Session and DB are request-time data: this runs only under the page's <Suspense>.
export async function DashboardContent({ add }: { add?: { reason?: string; site?: string; limit?: string; url?: string } } = {}) {
  const user = await getSessionUser(await headers());
  if (!user) redirect(`/sign-in?next=${encodeURIComponent("/dashboard")}`);
  const { paid, inactive } = await getPaidState(db, user);
  const cards = await listSiteCards(db, user.id, new Date(), paid);
  return <DashboardView cards={cards} paid={paid} inactive={inactive} add={parseNotice(add)} />;
}
