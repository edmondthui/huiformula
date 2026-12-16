import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { APP_PAD, AppPageHeader, PANEL, TEXT_LINK } from "@/components/app/ui";
import { getSessionUser } from "@/lib/auth/auth";
import { DeleteAccountForm } from "./delete-account-form";

// Session is request-time data: read only under the page's <Suspense>.
async function AccountContent() {
  const user = await getSessionUser(await headers());
  if (!user) redirect(`/sign-in?next=${encodeURIComponent("/account")}`);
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
            This cancels any subscription right away, disconnects Google Search Console, and permanently deletes your sites,
            audits, daily checks, review queue, articles, AI key, and WordPress and Shopify connections. It can&apos;t be undone. Stripe keeps
            its invoices for tax records. Remove the &ldquo;HUI&rdquo; Application Password in WordPress if you no longer want it there. Also remove HUI under Apps in your Shopify admin.
          </p>
        </div>
        <DeleteAccountForm />
      </section>
    </div>
  );
}

export default function AccountPage() {
  return (
    <main className={`mx-auto w-full max-w-3xl flex-1 ${APP_PAD}`}>
      <Suspense fallback={<p role="status" className="text-sm text-fog-400">Loading.</p>}>
        <AccountContent />
      </Suspense>
    </main>
  );
}
