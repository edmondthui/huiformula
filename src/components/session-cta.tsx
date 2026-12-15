import { cn } from "cn";
import { ArrowRight } from "lucide-react";
import { headers } from "next/headers";
import Link from "next/link";
import { type ReactNode, Suspense } from "react";
import { AuditCta } from "@/components/home/audit-cta";
import { buttonVariants } from "@/components/ui/button";
import { getSessionUser } from "@/lib/auth/auth";

/** Label for the signed-in version of the primary CTA. */
export const DASHBOARD_CTA_LABEL = "Go to my dashboard";

/** The primary CTA for a signed-in user: their free audit is behind them, so it opens the dashboard. */
export function DashboardCta({
  className,
  size = "cta",
  label = DASHBOARD_CTA_LABEL,
}: {
  className?: string;
  size?: "cta" | "md" | "nav";
  label?: string;
}) {
  return (
    <Link href="/dashboard" className={cn(buttonVariants({ variant: "cta", size }), className)}>
      {label}
      <ArrowRight aria-hidden />
    </Link>
  );
}

async function Switch({ visitor, signedIn }: { visitor: ReactNode; signedIn: ReactNode }) {
  const user = await getSessionUser(await headers());
  return <>{user ? signedIn : visitor}</>;
}

/**
 * Renders `signedIn` for a signed-in user and `visitor` for everyone else. The visitor version is the
 * Suspense fallback, so pages stay prerendered and only this spot waits on the session.
 */
export function SessionSwitch({ visitor, signedIn }: { visitor: ReactNode; signedIn: ReactNode }) {
  return (
    <Suspense fallback={visitor}>
      <Switch visitor={visitor} signedIn={signedIn} />
    </Suspense>
  );
}

/** Closing CTA of the case study pages: the free audit for visitors, the dashboard when signed in. */
export function PageEndCta() {
  return (
    <div className="mt-14 flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:gap-6">
      <SessionSwitch
        visitor={
          <>
            <AuditCta href="/#audit" />
            <p className="text-sm text-muted-foreground">See what HUI finds on your site. The audit is free.</p>
          </>
        }
        signedIn={
          <>
            <DashboardCta />
            <p className="text-sm text-muted-foreground">Your audits, rankings and approvals are on your dashboard.</p>
          </>
        }
      />
    </div>
  );
}
