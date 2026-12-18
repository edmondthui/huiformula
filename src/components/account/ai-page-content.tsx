import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { HouseKeyNotice } from "@/components/app/house-key-notice";
import { AppPageHeader } from "@/components/app/ui";
import { AiKeyPanel } from "@/components/account/ai-key-form";
import { LockedTab } from "@/components/site/locked-tab";
import { getActiveKey, getCredentialSummary, monthlyTokensUsed, recentKeyRuns } from "@/lib/ai/credentials";
import { getSessionUser } from "@/lib/auth/auth";
import { aiKeyAllowed, getPaidState } from "@/lib/billing/entitlement";
import { signedInPlanDestination } from "@/lib/billing/plan-destination";
import { db } from "@/lib/db/client";

// Session and DB are request-time data: this runs only under the page's <Suspense>.
export async function AiPageContent({ searchParams }: { searchParams: Promise<{ ai?: string | string[] }> }) {
  const { ai } = await searchParams;
  const user = await getSessionUser(await headers());
  if (!user) redirect(`/sign-in?next=${encodeURIComponent("/account/ai")}`);
  // A store that pays through Shopify opens this page too: its site's AI work runs on the owner's key, else HUI's.
  if (!(await aiKeyAllowed(db, user))) {
    const { inactive } = await getPaidState(db, user);
    return <LockedTab title="Your AI key" destination={await signedInPlanDestination(db, user.id)} inactive={inactive} />;
  }
  const [summary, tokensThisMonth, runs, activeKey] = await Promise.all([
    getCredentialSummary(db, user.id),
    monthlyTokensUsed(db, user.id, new Date()),
    recentKeyRuns(db, user.id, 10),
    getActiveKey(db, user.id, null),
  ]);
  return (
    <div className="space-y-6">
      <AppPageHeader
        title="Your AI key"
        description="HUI runs its AI work on your own key, so you pay your provider directly. The key is encrypted, and only its last four characters are ever shown."
      />
      {activeKey?.source === "house" ? (
        <div className="space-y-2">
          <HouseKeyNotice link={false} />
          {activeKey.cap !== null ? (
            <p className="text-sm tabular-nums text-fog-400">
              {Math.min(tokensThisMonth, activeKey.cap).toLocaleString("en-US")} of {activeKey.cap.toLocaleString("en-US")} free tokens used this month.
            </p>
          ) : null}
        </div>
      ) : null}
      <AiKeyPanel summary={summary} tokensThisMonth={tokensThisMonth} runs={runs} flash={typeof ai === "string" ? ai : undefined} />
    </div>
  );
}
