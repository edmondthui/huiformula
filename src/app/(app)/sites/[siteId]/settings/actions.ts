"use server";

import { eq } from "drizzle-orm";
import { cookies, headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { sanitizeError } from "@/lib/ai/providers";
import { getSessionUser } from "@/lib/auth/auth";
import { getAccountEntitlement, hasPaidAccess } from "@/lib/billing/entitlement";
import { connectWordPress, disconnectWordPress, keepAllowedAutoTypes, resolveWpUrl, settleWpUrl } from "@/lib/connectors/connections";
import {
  buildAuthorizeUrl,
  findAuthorizeEndpoint,
  sealWpAuthState,
  WP_AUTH_COOKIE,
  WP_AUTH_COOKIE_PATH,
  WP_AUTH_TTL_SECONDS,
  wpCallbackUrl,
} from "@/lib/connectors/wp-authorize";
import { getOwnedSite } from "@/lib/dashboard/owned-site";
import { db } from "@/lib/db/client";
import { connections, siteSettings } from "@/lib/db/schema";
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
async function requirePaidOwner(siteId: string, pausedFlag: "wp" | "auto", allowPaused = false): Promise<{ id: string; paused: boolean }> {
  const user = await getSessionUser(await headers());
  if (!user) redirect(`/sign-in?next=${encodeURIComponent(settingsPath(siteId))}`);
  const site = await getOwnedSite(db, siteId, user.id);
  if (!site) notFound();
  if (!hasPaidAccess(await getAccountEntitlement(db, user))) redirect(settingsPath(siteId));
  if (site.pausedAt && !allowPaused) redirect(`${settingsPath(siteId)}?${pausedFlag}=paused`);
  return { id: user.id, paused: site.pausedAt !== null };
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

/** Destroys the stored password and turns every automatic fix off. */
export async function disconnectWp(siteId: string): Promise<void> {
  await requirePaidOwner(siteId, "wp", true);
  await disconnectWordPress(db, siteId);
  await db.update(siteSettings).set({ autoTypes: [], updatedAt: new Date() }).where(eq(siteSettings.siteId, siteId));
  redirect(`${settingsPath(siteId)}?wp=disconnected`);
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
