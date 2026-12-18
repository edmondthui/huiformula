import { and, desc, eq, sql } from "drizzle-orm";
import { cookies } from "next/headers";
import { notFound } from "next/navigation";
import { AiKeySummary } from "@/components/site/ai-key-summary";
import { RemoveSiteForm } from "@/components/site/remove-site-form";
import { VoiceStoryForm } from "@/components/site/voice-story-form";
import { WritingSettings } from "@/components/site/writing-settings";
import { AutoSwitches } from "@/components/site/auto-switches";
import { ConnectionCard } from "@/components/site/connection-card";
import { GscCard, parseGscFlash } from "@/components/site/gsc-card";
import { LOCKED_COPY } from "@/components/site/locked-tab";
import { INACTIVE_COPY } from "@/lib/billing/copy";
import Link from "next/link";
import { Notice } from "@/components/app/ui";
import { getActiveKey, getCredentialSummary } from "@/lib/ai/credentials";
import { getConnectionSummary, liveShopifyDomain, type ConnectionSummary } from "@/lib/connectors/connections";
import { refreshShopifyBilling, SHOPIFY_BILLING_STALE_MS, SHOPIFY_BILLING_UNPAID_RECHECK_MS } from "@/lib/billing/shopify-billing";
import { enqueueAuditRunFromWeb, getDailyTokenCap } from "@/lib/free-audit/enqueue";
import { shopifyLinkedSites } from "@/lib/connectors/shopify-links";
import { EXPIRED_MESSAGE, WP_ERROR_COOKIE } from "@/lib/connectors/wp-authorize";
import { requireSiteContext } from "@/lib/dashboard/site-context";
import { buildSiteView } from "@/lib/daily/view";
import { getPaidState } from "@/lib/billing/entitlement";
import { signedInPlanDestination } from "@/lib/billing/plan-destination";
import { billingHref, PLAN_LINK_LABEL } from "@/lib/billing/plan-links";
import { PAUSED_SITE_LABEL } from "@/lib/billing/plans";
import { db } from "@/lib/db/client";
import { runs, shopifyInstallations, siteSettings, sites } from "@/lib/db/schema";
import { getProfile } from "@/lib/articles/profile";
import { siteArticleLanguage } from "@/lib/articles/write";
import { listVerifiedProperties } from "@/lib/gsc/properties";
import { selectGscProperty } from "@/app/(app)/sites/[siteId]/actions";

type Query = { [key: string]: string | string[] | undefined };

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/** One message per `?shopify=` result (the link page and the Shopify actions); fixed copy only. */
export function shopifyFlash(query: Query): { text: string; error?: boolean } | null {
  switch (first(query.shopify)) {
    case "connected":
      return { text: "Your Shopify store is connected." };
    case "disconnected":
      return { text: "Shopify is disconnected. HUI turned automatic fixes off. HUI is still installed in your store until you remove it under Apps in your Shopify admin." };
    case "checked":
      return { text: "HUI checked your Shopify store." };
  }
  return null;
}

/** One message per `?wp=` / `?auto=` / `?shopify=` result from the settings actions. */
export function settingsFlash(query: Query, wpError?: string): { text: string; error?: boolean } | null {
  const shopify = shopifyFlash(query);
  if (shopify) return shopify;
  switch (first(query.wp)) {
    case "connected":
      return { text: "WordPress is connected." };
    case "rejected":
      return { text: "You didn't approve HUI in WordPress, so nothing was connected.", error: true };
    case "failed":
      return { text: wpError || "HUI couldn't connect to WordPress. Try again.", error: true };
    case "expired":
      return { text: wpError || EXPIRED_MESSAGE, error: true };
    case "paused":
      return { text: PAUSED_SITE_LABEL, error: true };
    case "disconnected":
      return { text: "WordPress is disconnected. HUI deleted its application password and turned automatic fixes off." };
  }
  switch (first(query.auto)) {
    case "saved":
      return { text: "Automatic fixes saved." };
    case "paused":
      return { text: `${PAUSED_SITE_LABEL}. You can turn automatic fixes off, but not on, until your plan allows this site again.`, error: true };
    case "invalid":
      return { text: "Those settings were not valid, so nothing was saved.", error: true };
  }
  switch (first(query.writing)) {
    case "saved":
      return { text: "Writing settings saved." };
    case "invalid":
      return { text: "Those writing settings were not valid, so nothing was saved. Use a language code such as en or pt-BR.", error: true };
  }
  switch (first(query.voice)) {
    case "rebuilding":
      return { text: "HUI is reading your site to learn your voice again. Reload in a minute." };
    case "busy":
      return { text: "HUI is already reading your site. Wait for it to finish.", error: true };
    case "edited":
      return { text: "You've edited the voice yourself, so HUI won't replace it.", error: true };
    case "paused":
      return { text: `${PAUSED_SITE_LABEL}. HUI can't learn your voice again until your plan allows this site.`, error: true };
    case "no_key":
      return { text: "Add your AI key first so HUI can learn your voice.", error: true };
    case "failed":
      return { text: "HUI couldn't start reading your site. Try again.", error: true };
    case "invalid":
      return { text: "That save was not valid, so nothing was saved.", error: true };
  }
  return null;
}

/** The connect error the WordPress callback left for this page (short-lived cookie). */
async function readWpError(): Promise<string | undefined> {
  return (await cookies()).get(WP_ERROR_COOKIE)?.value?.slice(0, 300) || undefined;
}

/** A settings row: what it is on the left, the controls on the right (stacked below lg). */
function Section({ title, description, region = true, children }: { title: string; description?: string; region?: boolean; children: React.ReactNode }) {
  return (
    <section aria-label={region ? title : undefined} className="grid gap-3 border-t border-ink-700/80 pt-6 lg:grid-cols-[15rem_minmax(0,1fr)] lg:gap-10">
      <div className="space-y-1">
        <h2 className="text-[15px] font-semibold tracking-[-0.01em]">{title}</h2>
        {description ? <p className="text-[13px] leading-relaxed text-fog-400">{description}</p> : null}
      </div>
      <div className="min-w-0">{children}</div>
    </section>
  );
}

/** Same row layout for a block that carries its own heading. */
function Row({ label, description, children }: { label: string; description?: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-3 border-t border-ink-700/80 pt-6 lg:grid-cols-[15rem_minmax(0,1fr)] lg:gap-10">
      <div aria-hidden className="hidden space-y-1 lg:block">
        <p className="text-[15px] font-semibold tracking-[-0.01em] text-fog-100">{label}</p>
        {description ? <p className="text-[13px] leading-relaxed text-fog-400">{description}</p> : null}
      </div>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

/**
 * Opening Settings re-checks the store's plan with Shopify when the stored answer is older than
 * `SHOPIFY_BILLING_STALE_MS`, or older than `SHOPIFY_BILLING_UNPAID_RECHECK_MS` while that answer is
 * "none" (a plan chosen a moment ago shows within a minute); a newly paid site's first audit starts
 * at once. Best-effort: a failure keeps the stored answer and logs the error's name and the shop only.
 */
async function recheckShopifyPlan(shop: string): Promise<void> {
  try {
    const [install] = await db.select({ billingStatus: shopifyInstallations.billingStatus }).from(shopifyInstallations).where(eq(shopifyInstallations.shopDomain, shop));
    await refreshShopifyBilling(db, shop, {
      maxAgeMs: install?.billingStatus === "active" ? SHOPIFY_BILLING_STALE_MS : SHOPIFY_BILLING_UNPAID_RECHECK_MS,
      startAudit: { dailyTokenCap: getDailyTokenCap(), enqueue: enqueueAuditRunFromWeb },
    });
  } catch (err) {
    console.error(`shopify plan re-check failed: ${err instanceof Error ? err.name : "unknown error"} ${shop}`);
  }
}

export async function SettingsContent({
  params,
  searchParams,
}: {
  params: Promise<{ siteId: string }>;
  searchParams: Promise<Query>;
}) {
  const [{ siteId }, query] = await Promise.all([params, searchParams]);
  const { user, site } = await requireSiteContext(siteId, `/sites/${siteId}/settings`);
  // A store's plan is billed by Shopify: re-check a stale answer first, since it decides what this page shows.
  const shop = await liveShopifyDomain(db, siteId);
  if (shop) await recheckShopifyPlan(shop);
  const { paid, inactive } = await getPaidState(db, user, siteId);
  const paused = site.pausedAt !== null;
  const view = await buildSiteView(db, siteId, user.id, new Date(), user.email, paid);
  if (!view) notFound();

  let properties: string[] | null = null;
  let propertiesFailed = false;
  if (view.gsc.state === "pick_property") {
    try {
      properties = await listVerifiedProperties(db, siteId, user.id);
    } catch {
      propertiesFailed = true;
    }
  }

  // Paid-plan sections. Every value passed down is secret-free (summaries and masks only).
  // A Shopify-connected site without a plan still shows its connection: the store's plan link and Disconnect.
  const unpaidShopify: ConnectionSummary | null = !paid && shop ? await getConnectionSummary(db, siteId) : null;
  // An unpaid site with no store shows where the account chooses a plan.
  const destination = !paid && !unpaidShopify ? await signedInPlanDestination(db, user.id) : null;
  // Remove site: whether this store has a HUI charge of its own, which outlives the site.
  const storeCharged = paid && shop ? (await shopifyLinkedSites(db, user.id)).some((s) => s.id === siteId && s.planActive) : false;
  const [connection, credential, settings, activeKey] = paid
    ? await Promise.all([
        getConnectionSummary(db, siteId),
        getCredentialSummary(db, user.id),
        db.select({ autoTypes: siteSettings.autoTypes }).from(siteSettings).where(eq(siteSettings.siteId, siteId)),
        getActiveKey(db, user.id),
      ])
    : [null, null, [], null];
  const [writing] = paid
    ? await db
        .select({ interviewsEnabled: sites.interviewsEnabled, articlePublishStatus: sites.articlePublishStatus, articleLanguage: sites.articleLanguage })
        .from(sites)
        .where(eq(sites.id, siteId))
    : [null];
  const profile = paid ? await getProfile(db, siteId) : null;
  const [voiceRun] = paid
    ? await db
        .select({ status: runs.status, error: runs.error })
        .from(runs)
        .where(and(eq(runs.siteId, siteId), eq(runs.type, "voice")))
        .orderBy(sql`${runs.startedAt} desc nulls last`, desc(runs.id))
        .limit(1)
    : [];
  const voiceBuilding = voiceRun?.status === "queued" || voiceRun?.status === "running";
  const detectedLanguage = paid && writing && !writing.articleLanguage ? await siteArticleLanguage(db, siteId) : "en";
  const capabilities = connection?.status === "active" ? connection.capabilities : [];
  // A Shopify result shows even without a paid plan: a store without a plan can still disconnect.
  const flash = paid ? settingsFlash(query, ["failed", "expired"].includes(first(query.wp) ?? "") ? await readWpError() : undefined) : shopifyFlash(query);

  return (
    <div className="space-y-6">
      {flash ? (
        <Notice role={flash.error ? "alert" : "status"} tone={flash.error ? "danger" : "success"}>{flash.text}</Notice>
      ) : null}
      {paid && paused ? (
        <p role="status" className="rounded-xl border border-amber-400/25 bg-amber-400/[0.07] px-4 py-3 text-sm text-fog-200">
          {PAUSED_SITE_LABEL}. Automatic fixes and proposals don&apos;t run, and you can&apos;t connect WordPress or turn automatic fixes on, until your plan allows this site again. You can still turn automatic fixes off or disconnect.
        </p>
      ) : null}
      <Section title="Site" description="The address HUI checks every day." region={false}>
        <p className="break-all rounded-xl border border-ink-700 bg-ink-900 px-4 py-3 font-mono text-sm text-fog-200">{site.url}</p>
      </Section>
      {paid ? (
        <>
          <Section title="Connection" description="Connect WordPress or Shopify so HUI can apply the fixes you approve.">
            <ConnectionCard siteId={siteId} siteUrl={site.url} summary={connection} />
          </Section>
          <Section title="AI key" description="HUI writes titles, descriptions and articles on your own key.">
            <AiKeySummary
              summary={credential ? { provider: credential.provider, model: credential.model, keyMask: credential.keyMask } : null}
              houseKey={activeKey?.source === "house"}
            />
          </Section>
          <Section title="Automatic fixes" description="Fix types HUI may apply without asking you first.">
            <AutoSwitches siteId={siteId} capabilities={capabilities} autoTypes={settings[0]?.autoTypes ?? []} />
          </Section>
          {writing && profile ? (
            <>
              <Section title="Writing" description="How HUI writes your articles and what happens when you approve one.">
                <WritingSettings
                  siteId={siteId}
                  interviewsEnabled={writing.interviewsEnabled}
                  articlePublishStatus={writing.articlePublishStatus}
                  articleLanguage={writing.articleLanguage}
                  detectedLanguage={detectedLanguage}
                  shopify={!!shop}
                />
              </Section>
              <Section title="Voice and story" description="HUI reads both before every article. Edit them any time.">
                {voiceRun?.status === "failed" && voiceRun.error ? (
                  <Notice tone="warning" role="status" className="mb-4">{voiceRun.error}</Notice>
                ) : null}
                <VoiceStoryForm
                  siteId={siteId}
                  voice={profile.voice}
                  story={profile.story}
                  updatedAt={profile.updatedAt.toISOString()}
                  full={profile.fullSince !== null}
                  canRebuild={profile.ownerEditedAt === null}
                  rebuildBlocked={paused ? "Rebuilding is off while this site is paused." : null}
                  voiceBuilding={voiceBuilding}
                />
              </Section>
            </>
          ) : null}
        </>
      ) : unpaidShopify ? (
        <Section title="Connection" description="HUI applies the fixes you approve once your store has a HUI plan.">
          <ConnectionCard siteId={siteId} siteUrl={site.url} summary={unpaidShopify} />
        </Section>
      ) : (
        <Section title="Connection">
          <p className="rounded-2xl border border-dashed border-ink-600 px-5 py-5 text-sm text-fog-300">
            {inactive ? INACTIVE_COPY : LOCKED_COPY}{" "}
            {destination ? (
              <Link href={inactive ? billingHref(destination) : destination.href} className="font-medium text-accent-400 underline-offset-4 hover:underline">
                {inactive ? "Reactivate" : PLAN_LINK_LABEL.see}
              </Link>
            ) : null}
          </p>
        </Section>
      )}
      <Row label="Search Console" description="Read-only access to clicks, impressions and positions.">
      <GscCard
        siteId={siteId}
        domain={view.domain}
        gsc={view.gsc}
        flash={parseGscFlash(query.gsc)}
        properties={properties}
        propertiesFailed={propertiesFailed}
        pickAction={selectGscProperty}
      />
      </Row>
      {paid ? (
        <Section title="Remove site" description="Take this site off your account.">
          <div className="space-y-4 rounded-2xl border border-rose-400/20 bg-ink-900 px-5 py-5">
            <p className="text-sm leading-relaxed text-fog-300">
              This permanently deletes {view.domain} from HUI: its audits, daily checks, rankings, review queue, topics and
              articles, and its {shop ? "Shopify" : "WordPress"} and Search Console connections. Nothing on the site itself changes, and articles already
              published stay published. It can&apos;t be undone.{" "}
              {shop
                ? storeCharged
                  ? "This doesn't remove the HUI app from your Shopify store or cancel its Shopify charge. Cancel the charge on the Billing page before you remove the site, or remove HUI under Apps in your Shopify admin."
                  : "This doesn't remove the HUI app from your Shopify store. Do that in Shopify admin → Apps."
                : <>Remove the &ldquo;HUI&rdquo; Application Password in WordPress if you no longer want it there.</>}
            </p>
            <RemoveSiteForm siteId={siteId} domain={view.domain} />
          </div>
        </Section>
      ) : null}
    </div>
  );
}
