import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { cn } from "cn";
import { Globe, Plus } from "lucide-react";
import Link from "next/link";
import { AppPageHeader, EmptyState, Notice, PANEL, TEXT_LINK } from "@/components/app/ui";
import { buttonVariants } from "@/components/ui/button";
import { HouseKeyNotice } from "@/components/app/house-key-notice";
import { AddSiteForm, isAddSiteReason, type AddSiteNotice } from "@/components/dashboard/add-site-form";
import { SiteCard } from "@/components/dashboard/site-card";
import { getActiveKey } from "@/lib/ai/credentials";
import { getSessionUser } from "@/lib/auth/auth";
import { INACTIVE_COPY } from "@/lib/billing/copy";
import { getPaidState } from "@/lib/billing/entitlement";
import { listSiteCards, type SiteCard as SiteCardData } from "@/lib/dashboard/sites";
import { db } from "@/lib/db/client";

function InactiveNotice() {
  return (
    <Notice tone="warning">
      {INACTIVE_COPY}{" "}
      <Link href="/dashboard/billing" className={TEXT_LINK}>Reactivate</Link>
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
  add,
}: {
  cards: SiteCardData[];
  paid: boolean;
  inactive?: boolean;
  /** Paying, with no AI key of their own: the work runs on HUI's free key. */
  houseKey?: boolean;
  add?: AddSiteNotice;
}) {
  if (cards.length === 0) {
    return (
      <div className="space-y-6">
        <AppPageHeader title="Audit your first site" description="HUI scores your site and shows what to fix first." />
        {inactive ? <InactiveNotice /> : null}
        {paid && houseKey ? <HouseKeyNotice /> : null}
        {paid ? (
          <div className="space-y-4">
            <AddSiteForm notice={add} />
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
            <Link href="#add-site" className={buttonVariants({ variant: "default", size: "nav" })}>
              <Plus aria-hidden />
              Add a site
            </Link>
          ) : null
        }
      />
      {inactive ? <InactiveNotice /> : null}
      {paid && houseKey ? <HouseKeyNotice /> : null}
      <Summary cards={cards} />
      <ul className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {cards.map((c) => (
          <SiteCard key={c.siteId} card={c} />
        ))}
      </ul>
      {paid ? (
        <div className="space-y-4 pt-2">
          <AddSiteForm notice={add} />
          <AiKeyLink />
        </div>
      ) : null}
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
  const [cards, key] = await Promise.all([listSiteCards(db, user.id, new Date(), paid), paid ? getActiveKey(db, user.id) : null]);
  return <DashboardView cards={cards} paid={paid} inactive={inactive} houseKey={key?.source === "house"} add={parseNotice(add)} />;
}
