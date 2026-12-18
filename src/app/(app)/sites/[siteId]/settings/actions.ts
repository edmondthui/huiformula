"use server";

import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { cookies, headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { sanitizeError } from "@/lib/ai/providers";
import { getSessionUser } from "@/lib/auth/auth";
import { getActiveKey } from "@/lib/ai/credentials";
import { deleteSite } from "@/lib/account/delete";
import { enqueueBuildVoice } from "@/lib/articles/enqueue";
import { getProfile, saveOwnerProfile } from "@/lib/articles/profile";
import { getSiteEntitlement, hasPaidAccess } from "@/lib/billing/entitlement";
import { enforceSiteLimit } from "@/lib/billing/site-limit";
import { startFirstAuditOnce } from "@/lib/billing/shopify-billing";
import { enqueueAuditRunFromWeb, getDailyTokenCap } from "@/lib/free-audit/enqueue";
import {
  connectWordPress,
  disconnectWordPress,
  hasLiveShopifyLink,
  keepAllowedAutoTypes,
  resolveWpUrl,
  settleWpUrl,
  SHOPIFY_FIRST_MESSAGE,
} from "@/lib/connectors/connections";
import { refreshShopifyConnection, unlinkShopifyStore } from "@/lib/connectors/shopify-installation";
import {
  buildAuthorizeUrl,
  findAuthorizeEndpoint,
  sealWpAuthState,
  WP_AUTH_COOKIE,
  WP_AUTH_COOKIE_PATH,
  WP_AUTH_TTL_SECONDS,
  wpCallbackUrl,
} from "@/lib/connectors/wp-authorize";
import { storefrontOrigin, unlockStorefront } from "@/lib/crawl/storefront-password";
import { encryptSecret, SECRET_CONTEXT } from "@/lib/crypto/secrets";
import { getOwnedSite } from "@/lib/dashboard/owned-site";
import { db } from "@/lib/db/client";
import { connections, runs, siteSettings, sites } from "@/lib/db/schema";
import { CHANGE_TYPES, NEVER_AUTO, type ChangeType } from "@/lib/queue/types";

/** What the connect form shows after a refused connect. Never holds the password. */
export interface ConnectWpState {
  error?: string;
  /** What was typed, given back after a refusal so the form isn't emptied. Never the password. */
  wpUrl?: string;
  wpUser?: string;
}

const MAX_URL = 300;
const MAX_USER = 200;
const MAX_PASSWORD = 200;
/** More entries than there are types is not a real submission. */
const MAX_AUTO_ENTRIES = CHANGE_TYPES.length * 2;

const settingsPath = (siteId: string) => `/sites/${siteId}/settings`;

/**
 * Session, owner and paid-access re-check for every action. Non-owner: 404. Owner without paid
 * access: back to the tab. Paused site (over the plan's site limit): back with `?<pausedFlag>=paused`,
 * unless `allowPaused` (disconnecting only ever removes access, so it stays open; saving switches
 * checks for itself that it only turns types off). `paused` tells the caller.
 */
async function requirePaidOwner(siteId: string, pausedFlag: "wp" | "auto" | "voice", allowPaused = false): Promise<{ id: string; paused: boolean }> {
  const user = await getSessionUser(await headers());
  if (!user) redirect(`/sign-in?next=${encodeURIComponent(settingsPath(siteId))}`);
  const site = await getOwnedSite(db, siteId, user.id);
  if (!site) notFound();
  if (!hasPaidAccess(await getSiteEntitlement(db, user, siteId))) redirect(settingsPath(siteId));
  if (site.pausedAt && !allowPaused) redirect(`${settingsPath(siteId)}?${pausedFlag}=paused`);
  return { id: user.id, paused: site.pausedAt !== null };
}

/**
 * Session and owner only, for actions that only remove access or re-read a store: no paid check
 * (a store without a plan must still be able to disconnect) and allowed while paused.
 */
async function requireOwner(siteId: string): Promise<{ id: string; email: string; emailVerified: boolean }> {
  const user = await getSessionUser(await headers());
  if (!user) redirect(`/sign-in?next=${encodeURIComponent(settingsPath(siteId))}`);
  if (!(await getOwnedSite(db, siteId, user.id))) notFound();
  return user;
}

async function storedAutoTypes(siteId: string): Promise<ChangeType[]> {
  const [row] = await db.select({ autoTypes: siteSettings.autoTypes }).from(siteSettings).where(eq(siteSettings.siteId, siteId));
  return row?.autoTypes ?? [];
}

/** The types an active connection can apply; none for a manual, broken or disconnected site. */
async function activeCapabilities(siteId: string): Promise<ChangeType[]> {
  const [row] = await db
    .select({ status: connections.status, capabilities: connections.capabilities })
    .from(connections)
    .where(eq(connections.siteId, siteId));
  return row?.status === "active" ? row.capabilities : [];
}

async function writeAutoTypes(siteId: string, autoTypes: ChangeType[]): Promise<void> {
  await db
    .insert(siteSettings)
    .values({ siteId, autoTypes })
    .onConflictDoUpdate({ target: siteSettings.siteId, set: { autoTypes, updatedAt: new Date() } });
}

/** Stored automatic types, cut to what `allowed` holds (and never an always-ask type). */
function allowedAuto(types: readonly string[], allowed: readonly ChangeType[]): ChangeType[] {
  return CHANGE_TYPES.filter((t) => types.includes(t) && allowed.includes(t) && !NEVER_AUTO.includes(t));
}

/**
 * useActionState action (bind `siteId`). The Application Password goes straight to
 * `connectWordPress` (which encrypts it) and is never returned, logged or put in a URL.
 * Refusals come back as state; success goes back to Settings.
 */
export async function connectWp(siteId: string, _prev: ConnectWpState, formData: FormData): Promise<ConnectWpState> {
  await requirePaidOwner(siteId, "wp");
  if (await hasLiveShopifyLink(db, siteId)) return { error: SHOPIFY_FIRST_MESSAGE };
  const wpUrl = formData.get("wpUrl");
  const wpUser = formData.get("wpUser");
  const appPassword = formData.get("appPassword");
  if (typeof wpUrl !== "string" || typeof wpUser !== "string" || typeof appPassword !== "string") {
    return { error: "Enter your WordPress address, username and application password." };
  }
  if (wpUrl.length > MAX_URL) return { error: "That WordPress address is too long." };
  if (wpUser.length > MAX_USER) return { error: "That username is too long." };
  if (appPassword.length > MAX_PASSWORD) return { error: "That application password is too long." };

  const result = await connectWordPress(db, siteId, { wpUrl, wpUser, appPassword });
  if (!result.ok) return { error: sanitizeError(result.error, [appPassword, appPassword.trim()]), wpUrl, wpUser };

  await keepAllowedAutoTypes(db, siteId);
  redirect(`${settingsPath(siteId)}?wp=connected`);
}

/** What the one-click connect form shows after a refusal. */
export interface StartWpState {
  error?: string;
  wpUrl?: string;
}

/**
 * useActionState action (bind `siteId`): one-click connect. Checks the address, finds the
 * site's WordPress "Approve HUI" screen, stores a sealed state cookie and sends the owner
 * there. WordPress then calls `/api/wp/callback` with a new Application Password.
 */
export async function startWpConnect(siteId: string, _prev: StartWpState, formData: FormData): Promise<StartWpState> {
  const user = await requirePaidOwner(siteId, "wp");
  // Before the owner is sent to approve a password in WordPress that HUI would then refuse.
  if (await hasLiveShopifyLink(db, siteId)) return { error: SHOPIFY_FIRST_MESSAGE };
  const input = formData.get("wpUrl");
  if (typeof input !== "string" || input.trim() === "") return { error: "Enter your WordPress address." };
  if (input.length > MAX_URL) return { error: "That WordPress address is too long." };
  const resolved = await resolveWpUrl(db, siteId, input);
  if (!resolved.ok) return { error: resolved.error, wpUrl: input };
  const wpUrl = await settleWpUrl(resolved.wpUrl);
  const endpoint = await findAuthorizeEndpoint(wpUrl);
  if (!endpoint.ok) return { error: endpoint.error, wpUrl: input };

  const { cookie, nonce } = sealWpAuthState({ siteId, accountId: user.id, wpUrl });
  // WordPress only accepts an https callback; production must name HUI's own address.
  const base = process.env.BETTER_AUTH_URL || (process.env.NODE_ENV === "production" ? "" : `https://${(await headers()).get("host")}`);
  if (!base) return { error: "HUI can't start a WordPress connection right now. Connect with an Application Password below.", wpUrl: input };
  (await cookies()).set(WP_AUTH_COOKIE, cookie, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: WP_AUTH_COOKIE_PATH,
    maxAge: WP_AUTH_TTL_SECONDS,
  });
  redirect(buildAuthorizeUrl(endpoint.url, wpCallbackUrl(base, nonce)));
}

/** Destroys the stored password and turns every automatic fix off. A Shopify link is left alone. */
export async function disconnectWp(siteId: string): Promise<void> {
  await requirePaidOwner(siteId, "wp", true);
  const [row] = await db.select({ platform: connections.platform }).from(connections).where(eq(connections.siteId, siteId));
  if (row?.platform === "shopify") redirect(settingsPath(siteId));
  await disconnectWordPress(db, siteId);
  await db.update(siteSettings).set({ autoTypes: [], updatedAt: new Date() }).where(eq(siteSettings.siteId, siteId));
  redirect(`${settingsPath(siteId)}?wp=disconnected`);
}

/**
 * Disconnects the site from its Shopify store (automatic types cut). The app stays installed and
 * the store keeps its Shopify charge until the merchant removes HUI in Shopify admin; nothing in
 * the store is touched. Owner and session only: no paid check, allowed while paused.
 */
export async function disconnectShopifyAction(siteId: string): Promise<void> {
  await requireOwner(siteId);
  // A site with no live Shopify link (a stale form, or a WordPress site) has nothing to disconnect.
  if (!(await hasLiveShopifyLink(db, siteId))) redirect(settingsPath(siteId));
  await unlinkShopifyStore(db, siteId);
  redirect(`${settingsPath(siteId)}?shopify=disconnected`);
}

/**
 * The Connection card's "Check now": re-reads the store's name and domain and the connection's
 * types (one Admin API call). Owner and session only: no paid check, allowed while paused.
 */
export async function checkShopifyAction(siteId: string): Promise<void> {
  await requireOwner(siteId);
  await refreshShopifyConnection(db, siteId);
  redirect(`${settingsPath(siteId)}?shopify=checked`);
}

/** What the storefront password form shows. Never holds the password. */
export interface StorefrontPasswordState {
  error?: string;
  saved?: boolean;
}

const UNLOCK_REFUSED: Record<"wrong_password" | "not_protected" | "error", string> = {
  wrong_password: "That password didn't open the storefront.",
  not_protected: "Your storefront isn't behind a password, so HUI doesn't need one.",
  error: "HUI couldn't reach your storefront to check the password. Try again in a few minutes.",
};

/**
 * useActionState action (bind `siteId`): the password of a password-protected Shopify storefront,
 * so the crawl can read its pages. Only for a site linked to a Shopify store; the password must
 * open the store's storefront before it is stored, encrypted. An empty value clears it. Owner and
 * session only: reading a store is not plan-gated, so no paid check and allowed while paused. The
 * password is never returned, logged or put in a URL.
 *
 * When a password is stored and the site has paid access but its only audit (or daily) runs met
 * the locked storefront, its first audit is queued again through the same first-audit path
 * (`startFirstAuditOnce`): once, and never when an audit already read its pages.
 */
export async function saveStorefrontPassword(siteId: string, _prev: StorefrontPasswordState, formData: FormData): Promise<StorefrontPasswordState> {
  const user = await requireOwner(siteId);
  const password = formData.get("storefrontPassword");
  if (typeof password !== "string") return { error: "Enter the storefront password." };
  if (password === "") {
    await db.update(siteSettings).set({ storefrontPasswordEnc: null, updatedAt: new Date() }).where(eq(siteSettings.siteId, siteId));
    return { saved: false };
  }
  if (password.length > MAX_PASSWORD) return { error: "That password is too long." };
  const store = await storefrontOrigin(db, siteId);
  if (!store) return { error: "A storefront password is only used for a site connected to a Shopify store." };

  const unlock = await unlockStorefront(store.origin, password);
  if (!unlock.ok) return { error: UNLOCK_REFUSED[unlock.reason] };
  const storefrontPasswordEnc = encryptSecret(password, SECRET_CONTEXT.storefrontPassword(siteId));
  await db
    .insert(siteSettings)
    .values({ siteId, storefrontPasswordEnc })
    .onConflictDoUpdate({ target: siteSettings.siteId, set: { storefrontPasswordEnc, updatedAt: new Date() } });
  try {
    if (hasPaidAccess(await getSiteEntitlement(db, user, siteId))) {
      await startFirstAuditOnce(db, siteId, user.id, new Date(), { dailyTokenCap: getDailyTokenCap(), enqueue: enqueueAuditRunFromWeb });
    }
  } catch (err) {
    // The password is saved either way; the next daily check reads the pages.
    console.error(`storefront first audit failed: ${err instanceof Error ? err.name : "unknown"}`);
  }
  return { saved: true };
}

/**
 * Saves the automatic-fix switches. Keeps only types the active connection can apply and
 * never the always-ask types; a manual or broken site can only turn everything off.
 * A paused site (over the plan's site limit) may only turn types off: a save that asks for any
 * type that isn't on now goes back with `?auto=paused` and changes nothing.
 */
export async function saveAutoTypes(siteId: string, types: string[]): Promise<void> {
  const { paused } = await requirePaidOwner(siteId, "auto", true);
  if (!Array.isArray(types) || types.length > MAX_AUTO_ENTRIES || !types.every((t) => typeof t === "string")) {
    redirect(`${settingsPath(siteId)}?auto=invalid`);
  }
  if (paused) {
    // Judged on what the owner asked for (any real type), not on what the connection would keep,
    // so asking to turn a type on always gets the paused message.
    const current = await storedAutoTypes(siteId);
    if (!allowedAuto(types, CHANGE_TYPES).every((t) => current.includes(t))) redirect(`${settingsPath(siteId)}?auto=paused`);
  }
  await writeAutoTypes(siteId, allowedAuto(types, await activeCapabilities(siteId)));
  redirect(`${settingsPath(siteId)}?auto=saved`);
}

/** A BCP 47 language tag ("en", "pt-BR", "zh-Hant-TW"), 35 characters at most. */
const LANGUAGE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const MAX_LANGUAGE = 35;

/**
 * Saves how HUI writes: interview first or draft by itself, what Approve creates in WordPress, and
 * the article language (null = the site's own). Spends nothing, so a paused site may still save.
 */
export async function saveWritingSettings(
  siteId: string,
  input: { interviewsEnabled: boolean; articlePublishStatus: "draft" | "publish"; articleLanguage: string | null },
): Promise<void> {
  await requirePaidOwner(siteId, "auto", true);
  const language = typeof input?.articleLanguage === "string" ? input.articleLanguage.trim() : input?.articleLanguage;
  const valid =
    typeof input?.interviewsEnabled === "boolean" &&
    (input.articlePublishStatus === "draft" || input.articlePublishStatus === "publish") &&
    (language === null || (typeof language === "string" && language.length <= MAX_LANGUAGE && LANGUAGE.test(language)));
  if (!valid) redirect(`${settingsPath(siteId)}?writing=invalid`);
  await db
    .update(sites)
    .set({ interviewsEnabled: input.interviewsEnabled, articlePublishStatus: input.articlePublishStatus, articleLanguage: language })
    .where(eq(sites.id, siteId));
  redirect(`${settingsPath(siteId)}?writing=saved`);
}

/** What the voice and story form shows after a save. `updatedAt` is the file version the next save must name. */
export type VoiceStoryState =
  | { status: "saved"; updatedAt: string }
  | { status: "stale"; voice: string; story: string; updatedAt: string }
  | { status: "too_long" };

/**
 * useActionState action (bind `siteId`). The owner's save is versioned on the version the page
 * loaded (`expectedUpdatedAt`): when HUI changed the files since, nothing is saved and the current
 * text comes back. Spends nothing, so a paused site may still save. Never logs the text.
 */
export async function saveVoiceStory(siteId: string, _prev: VoiceStoryState | null, formData: FormData): Promise<VoiceStoryState> {
  await requirePaidOwner(siteId, "voice", true);
  const voice = formData.get("voice");
  const story = formData.get("story");
  const version = formData.get("expectedUpdatedAt");
  const expectedUpdatedAt = typeof version === "string" ? new Date(version) : null;
  if (typeof voice !== "string" || typeof story !== "string" || !expectedUpdatedAt || Number.isNaN(expectedUpdatedAt.getTime())) {
    redirect(`${settingsPath(siteId)}?voice=invalid`);
  }
  await getProfile(db, siteId);
  const res = await saveOwnerProfile(db, siteId, { voice, story, expectedUpdatedAt });
  if (res.ok) return { status: "saved", updatedAt: res.updatedAt.toISOString() };
  if (res.reason === "too_long") return { status: "too_long" };
  return { status: "stale", voice: res.current.voice, story: res.current.story, updatedAt: res.current.updatedAt.toISOString() };
}

/**
 * Learns the voice from the site again, on the owner's key. Only while the owner has never edited
 * the voice file (it would replace their text otherwise) and no voice run is queued or running.
 * A rebuild replaces the voice and never adds the site's story facts a second time. Spends AI
 * tokens, so a paused site is refused. The idempotency key names the cycle (the latest voice run), so
 * the first build's key doesn't swallow a rebuild, and repeats before a run exists run once.
 */
export async function rebuildVoice(siteId: string): Promise<void> {
  const { id } = await requirePaidOwner(siteId, "voice");
  const profile = await getProfile(db, siteId);
  if (profile.ownerEditedAt !== null) redirect(`${settingsPath(siteId)}?voice=edited`);
  const busy = await db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.siteId, siteId), eq(runs.type, "voice"), inArray(runs.status, ["queued", "running"])))
    .limit(1);
  if (busy.length > 0) redirect(`${settingsPath(siteId)}?voice=busy`);
  if (!(await getActiveKey(db, id, siteId))) redirect(`${settingsPath(siteId)}?voice=no_key`);
  // The key names the rebuild cycle: it changes only once a voice run has started and ended, so
  // repeats before the task's run row exists collapse into one run (the task inserts the row late).
  const [latest] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.siteId, siteId), eq(runs.type, "voice")))
    .orderBy(sql`${runs.startedAt} desc nulls last`, desc(runs.id))
    .limit(1);
  const cycle = latest?.id ?? profile.voiceBuiltAt?.toISOString() ?? "none";
  let outcome: "rebuilding" | "failed" = "rebuilding";
  try {
    await enqueueBuildVoice(siteId, `build-voice:${siteId}:rebuild:${cycle}`, { rebuild: true });
  } catch (err) {
    console.error("voice rebuild hand-off failed:", err instanceof Error ? err.name : "unknown error");
    outcome = "failed";
  }
  redirect(`${settingsPath(siteId)}?voice=${outcome}`);
}

export interface RemoveSiteState {
  error?: string;
}

const REMOVE_SITE_BUSY = "Something is running on this site right now (an audit, a daily check, topics or an article). Try again once it has finished.";
const REMOVE_SITE_STORE_BILLED = "This store carries your HUI plan. Cancel the plan on the Billing page first.";
const REMOVE_SITE_STORE_UNCHECKED = "HUI couldn't check with Shopify whether this store still has a charge. Nothing was removed. Try again in a minute.";
const REMOVE_SITE_FAILED = "HUI couldn't remove this site just now. Nothing was removed. Try again in a minute.";

/**
 * useActionState action, bound to `siteId`. Removes the site and everything HUI stored for it,
 * after the owner typed its domain. Paid sites only (the site's own entitlement, so a store paying
 * through Shopify counts): a free account's site carries its free audit claim, which removing would
 * hand back. The owner comes from the session, never the form.
 *
 * A site whose store holds a live HUI charge is refused until the plan is cancelled (ruling R20);
 * Shopify is asked, and while it can't answer and a charge may exist the site stays.
 * Any other site with a live Shopify link: its connection row goes with the site, which unlinks the store
 * (the installation and its tokens stay, since the app is still installed in Shopify, so the store
 * can be linked again), and the account's Stripe site limit is re-applied afterwards. Nothing in
 * the store changes.
 */
export async function removeSite(siteId: string, _prev: RemoveSiteState, formData: FormData): Promise<RemoveSiteState> {
  const user = await getSessionUser(await headers());
  if (!user) redirect(`/sign-in?next=${encodeURIComponent(settingsPath(siteId))}`);
  const site = await getOwnedSite(db, siteId, user.id);
  if (!site) notFound();
  if (!hasPaidAccess(await getSiteEntitlement(db, user, siteId))) redirect(settingsPath(siteId));
  const typed = formData.get("confirm");
  if (typeof typed !== "string" || typed.trim().toLowerCase() !== site.domain.toLowerCase()) {
    return { error: `Type ${site.domain} to confirm.` };
  }
  const shopifyLinked = await hasLiveShopifyLink(db, siteId);
  let result;
  try {
    result = await deleteSite(db, user.id, siteId);
  } catch (err) {
    console.error("site removal failed:", err instanceof Error ? err.name : "unknown");
    return { error: REMOVE_SITE_FAILED };
  }
  if (!result.deleted) {
    if (result.reason === "not_found") notFound();
    const why = { store_billed: REMOVE_SITE_STORE_BILLED, store_unchecked: REMOVE_SITE_STORE_UNCHECKED, busy: REMOVE_SITE_BUSY };
    return { error: why[result.reason] };
  }
  if (shopifyLinked) {
    // The store is unlinked with the site: re-apply the plan's site limit (best effort, logged by name).
    try {
      await enforceSiteLimit(db, user.id);
    } catch (err) {
      console.error(`site removal site limit failed: ${err instanceof Error ? err.name : "unknown"}`);
    }
  }
  // The sidebar's site list lives in the shared app layout, which a redirect alone doesn't
  // re-render: refresh it so the removed domain disappears straight away.
  revalidatePath("/", "layout");
  redirect("/dashboard");
}
