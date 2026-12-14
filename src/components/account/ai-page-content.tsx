import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { AiKeyPanel } from "@/components/account/ai-key-form";
import { LockedTab } from "@/components/site/locked-tab";
import { getCredentialSummary, monthlyTokensUsed, recentKeyRuns } from "@/lib/ai/credentials";
import { getSessionUser } from "@/lib/auth/auth";
import { getPaidState } from "@/lib/billing/entitlement";
import { db } from "@/lib/db/client";

// Session and DB are request-time data: this runs only under the page's <Suspense>.
export async function AiPageContent({ searchParams }: { searchParams: Promise<{ ai?: string | string[] }> }) {
  const { ai } = await searchParams;
  const user = await getSessionUser(await headers());
  if (!user) redirect(`/sign-in?next=${encodeURIComponent("/account/ai")}`);
  const { paid, inactive } = await getPaidState(db, user);
  if (!paid) return <LockedTab title="Your AI key" inactive={inactive} />;
  const [summary, tokensThisMonth, runs] = await Promise.all([
    getCredentialSummary(db, user.id),
    monthlyTokensUsed(db, user.id, new Date()),
    recentKeyRuns(db, user.id, 10),
  ]);
  return (
    <div className="space-y-6">
      <div className="space-y-2">
        <h1 className="font-heading text-2xl font-semibold">Your AI key</h1>
        <p className="text-sm text-muted-foreground">
          HUI runs its AI work on your own key, so you pay your provider directly. The key is encrypted, and only its last four characters are ever shown.
        </p>
      </div>
      <AiKeyPanel summary={summary} tokensThisMonth={tokensThisMonth} runs={runs} flash={typeof ai === "string" ? ai : undefined} />
    </div>
  );
}
