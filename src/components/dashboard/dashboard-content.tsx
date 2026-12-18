import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { cn } from "cn";
import { Globe, Plus } from "lucide-react";
import Link from "next/link";
import { AppPageHeader, EmptyState, Notice, PANEL, TEXT_LINK } from "@/components/app/ui";
import { buttonVariants } from "@/components/ui/button";
import { HouseKeyNotice } from "@/components/app/house-key-notice";
import { AddSiteButton } from "@/components/dashboard/add-site-button";
import { AddSiteForm } from "@/components/dashboard/add-site-form";
import { SiteCard } from "@/components/dashboard/site-card";
import { getActiveKey } from "@/lib/ai/credentials";
import { getSessionUser } from "@/lib/auth/auth";
import { INACTIVE_COPY } from "@/lib/billing/copy";
import { getPaidState } from "@/lib/billing/entitlement";
import { signedInPlanDestination } from "@/lib/billing/plan-destination";
import { billingHref } from "@/lib/billing/plan-links";
import { listSiteCards, type SiteCard as SiteCardData } from "@/lib/dashboard/sites";
import { db } from "@/lib/db/client";

function InactiveNotice({ href }: { href: string }) {
  return (
    <Notice tone="warning">
      {INACTIVE_COPY}{" "}
      <Link href={href} className={TEXT_LINK}>Reactivate</Link>
    </Notice>
  );
}

function AiKeyLink() {
  return (
    <p className="text-sm text-fog-400">
      <Link href="/account/ai" className={TEXT_LINK}>Your AI key</Link> powers written fixes and articles.
    </p>
  );
}

/** Three numbers that each lead somewhere: what waits for you, what runs, what needs a look. */
function Summary({ cards }: { cards: SiteCardData[] }) {
  const toReview = cards.reduce((n, c) => n + c.toReview, 0);
  const dailyOn = cards.filter((c) => c.daily.enabled).length;
  const attention = cards.filter((c) => c.daily.missed || c.paused || c.daily.lastRunStatus === "failed").length;
  const stats: { label: string; value: string; hint: string; tone?: string }[] = [
    { label: "Fixes waiting", value: String(toReview), hint: toReview === 0 ? "Nothing waits for you" : "Open a site to approve them", tone: toReview > 0 ? "text-accent-400" : undefined },
    { label: "Daily checks", value: `${dailyOn} of ${cards.length}`, hint: dailyOn === cards.length ? "Every site is checked daily" : "Turn them on in a site's Daily loop" },
    { label: "Need attention", value: String(attention), hint: attention === 0 ? "All sites healthy" : "Missed, failed or paused", tone: attention > 0 ? "text-amber-300" : undefined },
  ];
  return (
    <dl className={cn(PANEL, "grid divide-y divide-ink-700/80 sm:grid-cols-3 sm:divide-x sm:divide-y-0")}>
      {stats.map((s) => (
        <div key={s.label} className="flex flex-col gap-1 px-5 py-4">
          <dt className="text-[13px] text-fog-400">{s.label}</dt>
          <dd className={cn("text-2xl font-semibold tabular-nums tracking-[-0.02em] text-fog-100", s.tone)}>{s.value}</dd>
          <dd className="text-xs text-fog-500">{s.hint}</dd>
        </div>
      ))}
    </dl>
  );
}

export function DashboardView({
  cards,
  paid,
  inactive = false,
  houseKey = false,
  reactivateHref = billingHref(undefined),
}: {
  cards: SiteCardData[];
  paid: boolean;
  inactive?: boolean;
  /** Paying, with no AI key of their own: the work runs on HUI's free key. */
  houseKey?: boolean;
  /** Where Reactivate leads: HUI's plan picker for an account on the Shopify route, else Billing. */
  reactivateHref?: string;
}) {
  if (cards.length === 0) {
    return (
      <div className="space-y-6">
        <AppPageHeader title="Add your first site" description="HUI audits it straight away, scores it and shows what to fix first." />
        {inactive ? <InactiveNotice href={reactivateHref} /> : null}
        {paid && houseKey ? <HouseKeyNotice /> : null}
        {paid ? (
          <div className="space-y-4">
            <AddSiteForm />
            <AiKeyLink />
          </div>
        ) : (
          <EmptyState
            icon={Globe}
            title="No sites yet"
            action={
              <Link href="/#audit" className={buttonVariants({ variant: "default", size: "nav" })}>
                Run a free audit
              </Link>
            }
          >
            Start with a free audit of any public website. It takes a few minutes and needs no card.
          </EmptyState>
        )}
      </div>
    );
  }
  return (
    <div className="space-y-6">
      <AppPageHeader
        title="Your sites"
        description="Scores, daily checks and fixes waiting for you, for every site."
        actions={
          paid ? (
            <AddSiteButton className={buttonVariants({ variant: "default", size: "nav" })}>
              <Plus aria-hidden />
              Add a site
            </AddSiteButton>
          ) : null
        }
      />
      {inactive ? <InactiveNotice href={reactivateHref} /> : null}
      {paid && houseKey ? <HouseKeyNotice /> : null}
      <Summary cards={cards} />
      <ul className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {cards.map((c) => (
          <SiteCard key={c.siteId} card={c} />
        ))}
      </ul>
      {paid ? (
        <div className="pt-2">
          <AiKeyLink />
        </div>
      ) : null}
    </div>
  );
}

// Session and DB are request-time data: this runs only under the page's <Suspense>.
export async function DashboardContent() {
  const user = await getSessionUser(await headers());
  if (!user) redirect(`/sign-in?next=${encodeURIComponent("/dashboard")}`);
  const { paid, inactive } = await getPaidState(db, user);
  const reactivateHref = inactive ? billingHref(await signedInPlanDestination(db, user.id)) : undefined;
  const [cards, key] = await Promise.all([listSiteCards(db, user.id, new Date(), paid), paid ? getActiveKey(db, user.id, null) : null]);
  return <DashboardView cards={cards} paid={paid} inactive={inactive} houseKey={key?.source === "house"} reactivateHref={reactivateHref} />;
}
