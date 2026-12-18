import { and, eq } from "drizzle-orm";
import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { DeleteAccountForm } from "@/app/(app)/account/delete-account-form";
import { AppPageHeader, PANEL, TEXT_LINK } from "@/components/app/ui";
import { getSessionUser } from "@/lib/auth/auth";
import { db } from "@/lib/db/client";
import { connections, sites } from "@/lib/db/schema";

/** Whether any of the account's sites has a Shopify connection row (any status: the app may still be installed). */
async function hasShopifyConnection(accountId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: connections.id })
    .from(connections)
    .innerJoin(sites, eq(sites.id, connections.siteId))
    .where(and(eq(sites.accountId, accountId), eq(connections.platform, "shopify")))
    .limit(1);
  return row !== undefined;
}

// Session and DB are request-time data: this runs only under the page's <Suspense>.
export async function AccountContent() {
  const user = await getSessionUser(await headers());
  if (!user) redirect(`/sign-in?next=${encodeURIComponent("/account")}`);
  const shopify = await hasShopifyConnection(user.id);
  return (
    <div className="space-y-6">
      <AppPageHeader title="Account" description={`Signed in as ${user.email}.`} />
      <section className={`${PANEL} space-y-2 px-5 py-5`}>
        <h2 className="text-base font-semibold">Settings</h2>
        <ul className="space-y-1 text-sm">
          <li><Link href="/account/ai" className={TEXT_LINK}>Your AI key</Link></li>
          <li><Link href="/dashboard/billing" className={TEXT_LINK}>Billing</Link></li>
        </ul>
      </section>
      <section aria-labelledby="delete-account" className={`${PANEL} space-y-4 px-5 py-5`}>
        <div className="space-y-1.5">
          <h2 id="delete-account" className="text-base font-semibold">Delete account</h2>
          <p className="text-sm leading-relaxed text-fog-400">
            This cancels any plan right away, whether it is billed by card or through Shopify, disconnects Google Search Console, and permanently deletes your sites,
            audits, daily checks, review queue, articles, AI key, and WordPress and Shopify connections. It can&apos;t be undone. Stripe and Shopify keep
            their invoices. Remove the &ldquo;HUI&rdquo; Application Password in WordPress if you no longer want it there.
            {shopify ? " Also remove HUI under Apps in your Shopify admin." : null}
          </p>
        </div>
        <DeleteAccountForm />
      </section>
    </div>
  );
}
