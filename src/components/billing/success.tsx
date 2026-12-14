import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { getSessionUser } from "@/lib/auth/auth";
import { currentAccessSubscription } from "@/lib/billing/entitlement";
import { PLANS } from "@/lib/billing/plans";
import { db } from "@/lib/db/client";
import { ConfirmingPayment } from "@/components/billing/confirming-payment";

export { ConfirmingPayment };

/**
 * Where Stripe Checkout returns. Reads only the signed-in owner's subscription mirror (written by
 * the webhook); the `session_id` in the URL is never trusted or used to grant access. Until the
 * webhook lands it says "Confirming your payment…" and refreshes.
 * Session and DB are request-time data: this runs only under the page's <Suspense>.
 */
export async function BillingSuccessContent() {
  const user = await getSessionUser(await headers());
  if (!user) redirect("/sign-in?next=/billing/success");
  const sub = await currentAccessSubscription(db, user.id);
  if (!sub) return <ConfirmingPayment />;
  return (
    <div>
      <h1 className="font-heading text-2xl font-semibold">You&apos;re on {PLANS[sub.plan].name}.</h1>
      <Link
        href="/dashboard"
        className="mt-4 inline-flex h-10 items-center rounded-full bg-cta px-5 text-sm font-semibold text-cta-foreground hover:bg-cta-hover"
      >
        Go to your dashboard
      </Link>
    </div>
  );
}
