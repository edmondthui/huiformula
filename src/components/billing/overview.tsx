import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { openBillingPortal } from "@/app/billing/actions";
import { getSessionUser } from "@/lib/auth/auth";
import { activeSiteCount } from "@/lib/billing/checkout";
import { currentAccessSubscription, getAccountEntitlement } from "@/lib/billing/entitlement";
import { extraSitesFor, PLANS, type PlanId } from "@/lib/billing/plans";
import { db } from "@/lib/db/client";

const CTA = "inline-flex h-10 items-center rounded-full bg-cta px-5 text-sm font-semibold text-cta-foreground hover:bg-cta-hover";

const STATUS_LABEL: Record<string, string> = {
  active: "Active",
  trialing: "Trial",
  past_due: "Payment failed — update your card",
};

const formatDate = (d: Date) => d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });

function siteUsage(plan: PlanId, activeSites: number): string {
  if (plan === "agency") {
    return `${activeSites} sites (${PLANS.agency.includedSites} included + ${extraSitesFor("agency", activeSites)} extra)`;
  }
  return `${activeSites} of ${PLANS[plan].includedSites} ${PLANS[plan].includedSites === 1 ? "site" : "sites"}`;
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex justify-between gap-4 py-2">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="text-sm font-medium">{children}</dd>
    </div>
  );
}

/**
 * /dashboard/billing: what the account pays for, read from the subscription mirror.
 * Session and DB are request-time data: this runs only under the page's <Suspense>.
 */
export async function BillingOverview() {
  const user = await getSessionUser(await headers());
  if (!user) redirect("/sign-in?next=/dashboard/billing");
  const entitlement = await getAccountEntitlement(db, user);

  if (entitlement.source === "beta") {
    return (
      <section className="rounded-xl border bg-card px-5 py-8">
        <h1 className="font-heading text-2xl font-semibold">Billing</h1>
        <p className="mt-2 text-sm text-muted-foreground">You&apos;re in the HUI beta. No billing needed.</p>
      </section>
    );
  }

  const sub = await currentAccessSubscription(db, user.id);

  if (!sub) {
    return (
      <section className="rounded-xl border bg-card px-5 py-8">
        <h1 className="font-heading text-2xl font-semibold">Billing</h1>
        <p className="mt-2 text-sm text-muted-foreground">You don&apos;t have a plan yet.</p>
        <Link href="/pricing" className={`mt-4 ${CTA}`}>
          Choose a plan
        </Link>
      </section>
    );
  }

  const activeSites = await activeSiteCount(db, user.id);
  return (
    <section className="rounded-xl border bg-card px-5 py-8">
      <h1 className="font-heading text-2xl font-semibold">Billing</h1>
      <dl className="mt-4 divide-y">
        <Row label="Plan">{PLANS[sub.plan].name}</Row>
        <Row label="Billed">{sub.interval === "year" ? "Annual" : "Monthly"}</Row>
        <Row label="Status">
          <span className={sub.status === "past_due" ? "text-destructive" : undefined}>{STATUS_LABEL[sub.status] ?? sub.status}</span>
        </Row>
        {sub.currentPeriodEnd ? (
          <Row label={sub.cancelAtPeriodEnd ? "Ends" : "Renews"}>
            {sub.cancelAtPeriodEnd ? "Ends on " : "Renews on "}
            {formatDate(sub.currentPeriodEnd)}
          </Row>
        ) : null}
        <Row label="Sites">{siteUsage(sub.plan, activeSites)}</Row>
      </dl>
      {sub.plan === "agency" && sub.extraSites > 0 ? (
        // Stripe's Portal can't switch plans on a multi-product subscription (base + extra-site item).
        <p className="mt-6 text-sm text-muted-foreground">
          To change your plan or billing period, email hello@huiformula.com. You can still cancel or update your card in Manage billing.
        </p>
      ) : null}
      <form action={openBillingPortal} className="mt-6">
        <button type="submit" className={CTA}>
          Manage billing
        </button>
      </form>
    </section>
  );
}
