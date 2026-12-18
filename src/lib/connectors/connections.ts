/**
 * A site's connection: checking and storing a WordPress one (password encrypted), and
 * reporting on either platform's without a secret. Shopify linking lives in
 * `shopify-installation.ts`.
 */
import { and, eq, sql } from "drizzle-orm";
import { sanitizeError } from "@/lib/ai/providers";
import { safeFetch, type FetchLike } from "@/lib/crawl/safe-fetch";
import { decryptSecret, encryptSecret, SECRET_CONTEXT } from "@/lib/crypto/secrets";
import type { Db } from "@/lib/db/client";
import { connections, shopifyInstallations, siteSettings, sites } from "@/lib/db/schema";
import { currentAccessSubscription, shopifyWriteBlock } from "@/lib/billing/entitlement";
import type { Interval, PlanId } from "@/lib/billing/plans";
import { getShopifyAccountPlan, shopifyTestStores } from "@/lib/billing/shopify-account-plan";
import { CHANGE_TYPES, NEVER_AUTO, type ChangeType } from "@/lib/queue/types";
import { connectionStoppedMessage, type WritePlatform } from "./platform-copy";
import { isUuid } from "./shopify-links";
import { ConnectorError } from "./types";
import { rotateDeliveredPassword } from "./wp-app-password";
import { capabilitiesFor, versionAtLeast, type ConnectionStatus, type SeoPlugin } from "./wordpress";
import { AUTH_MESSAGE, CONNECTOR_USER_AGENT, wpClient, WpError, type WpClient } from "./wp-client";

export const CAPABILITY_MESSAGE =
  "That WordPress user can't edit posts and pages. Use an Administrator or Editor account.";
export const PLUGIN_MISSING_MESSAGE =
  "Connected. Install the HUI Connector plugin to let HUI change SEO titles, descriptions, canonicals, schema and redirects.";
/** Settings note while the plugin is older than 1.1.0 (no site-level endpoints). */
export const PLUGIN_UPDATE_MESSAGE =
  "Update the HUI Connector plugin to let HUI change robots.txt, llms.txt, redirects and title templates.";
const SITE_ENDPOINTS_SINCE = "1.1.0";
export const SUBFOLDER_MESSAGE =
  "HUI can't connect to WordPress installed in a subfolder yet. Use a site where WordPress runs at the main address.";
/** A site holds one connection: a live Shopify link (working or broken) is disconnected first. */
export const SHOPIFY_FIRST_MESSAGE = "This site is connected to Shopify. Disconnect Shopify first.";
export const wrongHostMessage = (domain: string) =>
  `That address isn't this site. Use the WordPress address for ${domain}.`;

const REQUIRED_CAPS = ["edit_posts", "edit_pages", "edit_others_posts"];
const SEO_PLUGINS: SeoPlugin[] = ["yoast", "rankmath", "aioseo", "none"];
const MAX_ERROR_LENGTH = 300;

export interface ConnectInput {
  wpUrl: string;
  wpUser: string;
  appPassword: string;
  /**
   * True when the password arrived in a URL (one-click connect): once the checks pass it is
   * swapped for a fresh Application Password and deleted (see `rotateDeliveredPassword`).
   */
  rotate?: boolean;
}

export type ConnectResult =
  | { ok: true; pluginInstalled: boolean; /** Set when there is something the owner should do next. */ message: string | null }
  | { ok: false; error: string };

export interface WordPressSummary {
  platform: "wordpress";
  status: "active" | "error" | "disconnected";
  wpUrl: string;
  wpUser: string;
  pluginInstalled: boolean;
  pluginVersion: string | null;
  seoPlugin: SeoPlugin | null;
  capabilities: ChangeType[];
  lastCheckedAt: Date | null;
  lastError: string | null;
  /** Something for the owner to do in Settings (for example update the plugin); null when nothing. */
  note: string | null;
}

/**
 * The account's one plan, from one Shopify store's point of view: `billing` (this store bills the
 * account's plan through Shopify), `covered` (another store does: `billingShopName`), `move_from_stripe`
 * (the plan is billed by card and must move to Shopify before HUI writes to the store; `tier` and
 * `interval` are the card plan's), `not_needed` (no Shopify plan, yet HUI may write to the store: a beta
 * owner, who is never asked to choose or move a plan) or `none`. `test`: the billing charge is a test charge,
 * which covers this store only: a store is never `covered` by another store's test charge.
 */
export interface ShopifyStorePlan {
  state: "billing" | "covered" | "move_from_stripe" | "not_needed" | "none";
  tier: PlanId | null;
  interval: Interval | null;
  billingShopName: string | null;
  test: boolean;
  /** On a `billing` store: true when it has only paid time left (a cancel) and no live charge of its own, so disconnecting it doesn't end the plan. */
  paidTimeOnly?: boolean;
  /**
   * On a development store with its own test charge (`billing`, `test`) that is not the account's
   * plan: whether the account's own plan is billed through another Shopify store, or not through
   * Shopify (a card plan, the beta list).
   */
  besidePlan?: "shopify" | "other";
  /** On a `billing` store whose downgrade waits for the end of the cycle: when the paid `tier` ends. It runs until then even if the store is disconnected. */
  paidUntil?: Date;
}

export interface ShopifySummary {
  platform: "shopify";
  status: "active" | "error" | "disconnected";
  shopDomain: string;
  shopName: string | null;
  capabilities: ChangeType[];
  lastCheckedAt: Date | null;
  lastError: string | null;
  note: string | null;
  /** The account's plan as this store sees it (see `ShopifyStorePlan`). No URL: every plan button goes to HUI's picker. */
  plan: ShopifyStorePlan;
  /** True when a storefront password is stored for the site. The password itself never leaves the server. */
  storefrontPasswordSaved?: boolean;
}

/** A site's connection as Settings shows it. No field holds a secret. */
export type ConnectionSummary = WordPressSummary | ShopifySummary;

export interface PluginStatus {
  pluginVersion: string | null;
  seoPlugin: SeoPlugin | null;
  canManageOptions: boolean;
  physicalRobotsTxt: boolean;
  physicalLlmsTxt: boolean;
}

const pluginNote = (pluginVersion: string | null): string | null =>
  pluginVersion !== null && !versionAtLeast(pluginVersion, SITE_ENDPOINTS_SINCE) ? PLUGIN_UPDATE_MESSAGE : null;

const bare = (host: string) => host.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");

/**
 * `https://host` when the input is this site's own host (or its `www.` twin); null for any
 * other host; `"subfolder"` when the address has a path (a pasted `/wp-admin/…` or
 * `/wp-login.php` at the root is fine and dropped).
 */
function normalizeWpUrl(input: string, site: { url: string; domain: string }): string | "subfolder" | null {
  const trimmed = input.trim();
  if (trimmed === "") return null;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.port !== "" || url.username !== "" || url.password !== "") return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const allowed = new Set([bare(site.domain)]);
  try {
    allowed.add(bare(new URL(site.url).hostname));
  } catch {
    // the domain alone decides
  }
  if (!allowed.has(bare(host))) return null;
  const path = url.pathname.replace(/^\/(wp-admin(\/.*)?|wp-login\.php)$/i, "/").replace(/\/+$/, "");
  return path === "" ? `https://${host}` : "subfolder";
}

/**
 * Many sites redirect `example.com` to `www.example.com` (or the reverse). HUI never follows
 * a redirect with credentials, so before connecting it asks the REST index once, without any,
 * and switches to the `www.` twin when that is exactly where WordPress points. Any other
 * answer (no redirect, another host, a path change, an error) keeps the address as given.
 */
export async function settleWpUrl(wpUrl: string, fetch: FetchLike = safeFetch): Promise<string> {
  try {
    const from = new URL(wpUrl);
    const res = await fetch(`${from.origin}/wp-json/`, {
      headers: { Accept: "application/json", "User-Agent": CONNECTOR_USER_AGENT },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status < 300 || res.status >= 400) return wpUrl;
    const location = res.headers.get("location");
    if (!location) return wpUrl;
    const to = new URL(location, `${from.origin}/wp-json/`);
    const host = to.hostname.toLowerCase().replace(/\.$/, "");
    const twin = host !== from.hostname && bare(host) === bare(from.hostname);
    if (to.protocol !== "https:" || to.port !== "" || !twin || !/^\/wp-json\/?$/.test(to.pathname)) return wpUrl;
    return `https://${host}`;
  } catch {
    return wpUrl;
  }
}

/**
 * The normalized WordPress address (`https://host`) for this site, or the message to show.
 * Same rules as connecting: the site's own host, no subfolder install.
 */
export async function resolveWpUrl(
  db: Db,
  siteId: string,
  input: string,
): Promise<{ ok: true; wpUrl: string } | { ok: false; error: string }> {
  const [site] = await db.select().from(sites).where(eq(sites.id, siteId));
  if (!site) return { ok: false, error: "Site not found." };
  const wpUrl = normalizeWpUrl(input, site);
  if (!wpUrl) return { ok: false, error: wrongHostMessage(site.domain) };
  if (wpUrl === "subfolder") return { ok: false, error: SUBFOLDER_MESSAGE };
  return { ok: true, wpUrl };
}

/**
 * After a (re)connect: a new login may apply fewer types than the last one, so stored
 * automatic types are cut to what the connection can apply (never an always-ask type).
 */
export async function keepAllowedAutoTypes(db: Db, siteId: string): Promise<void> {
  const [settings] = await db.select({ autoTypes: siteSettings.autoTypes }).from(siteSettings).where(eq(siteSettings.siteId, siteId));
  if (!settings || settings.autoTypes.length === 0) return;
  const [row] = await db
    .select({ status: connections.status, capabilities: connections.capabilities })
    .from(connections)
    .where(eq(connections.siteId, siteId));
  const allowed = row?.status === "active" ? row.capabilities : [];
  const autoTypes = CHANGE_TYPES.filter((t) => settings.autoTypes.includes(t) && allowed.includes(t) && !NEVER_AUTO.includes(t));
  await db.update(siteSettings).set({ autoTypes, updatedAt: new Date() }).where(eq(siteSettings.siteId, siteId));
}

/**
 * Best effort: deletes the Application Password HUI was just given but can't use (a one-click
 * connect that failed its checks), so no unused "HUI" password is left in WordPress.
 * True when WordPress confirmed the delete.
 */
export async function revokeAppPassword(
  wpUrl: string,
  wpUser: string,
  appPassword: string,
  fetch: FetchLike = safeFetch,
): Promise<boolean> {
  try {
    const client = wpClient({ wpUrl, wpUser, password: appPassword.trim() }, fetch);
    const me = await client.get<{ uuid?: unknown }>("/wp/v2/users/me/application-passwords/introspect");
    if (typeof me?.uuid !== "string" || !/^[0-9a-f-]{36}$/i.test(me.uuid)) return false;
    const res = await client.del<{ deleted?: unknown }>(`/wp/v2/users/me/application-passwords/${me.uuid}`);
    return res?.deleted === true;
  } catch {
    return false;
  }
}

/** Reads `/hui/v1/status`. A missing route (or a reply that isn't the plugin's) means "not installed". */
export async function readPluginStatus(client: ReturnType<typeof wpClient>): Promise<PluginStatus> {
  const none: PluginStatus = {
    pluginVersion: null,
    seoPlugin: null,
    canManageOptions: false,
    physicalRobotsTxt: false,
    physicalLlmsTxt: false,
  };
  let status: unknown;
  try {
    status = await client.get("/hui/v1/status");
  } catch (err) {
    if (err instanceof WpError && err.status === 404) return none;
    throw err;
  }
  if (typeof status !== "object" || status === null) return none;
  const s = status as Record<string, unknown>;
  if (s.plugin !== "hui-connector" || typeof s.version !== "string" || !/^\d+\.\d+\.\d+$/.test(s.version)) {
    return none;
  }
  return {
    pluginVersion: s.version,
    seoPlugin: SEO_PLUGINS.includes(s.seo as SeoPlugin) ? (s.seo as SeoPlugin) : "none",
    canManageOptions: s.canManageOptions === true,
    physicalRobotsTxt: s.physicalRobotsTxt === true,
    physicalLlmsTxt: s.physicalLlmsTxt === true,
  };
}

/**
 * Who the user is and what the plugin says: null when the user lacks the capabilities HUI
 * needs. Without the plugin, `manage_options` comes from the user's own capabilities (the
 * tagline needs only core settings).
 */
async function inspect(client: WpClient): Promise<ConnectionStatus | null> {
  const me = await client.get("/wp/v2/users/me", { context: "edit" });
  const caps = (typeof me === "object" && me !== null ? (me as Record<string, unknown>).capabilities : null) as
    | Record<string, unknown>
    | null
    | undefined;
  if (!caps || typeof caps !== "object" || !REQUIRED_CAPS.every((cap) => caps[cap] === true)) return null;
  const status = await readPluginStatus(client);
  return {
    ...status,
    canManageOptions: status.pluginVersion !== null ? status.canManageOptions : caps.manage_options === true,
  };
}

function connectError(err: unknown): string {
  if (err instanceof ConnectorError) {
    if (err.authFailed) return AUTH_MESSAGE;
    if (err.transient) return "HUI couldn't reach WordPress just now. Try again in a minute.";
    return err.message;
  }
  return "HUI couldn't connect to WordPress.";
}

export async function connectWordPress(
  db: Db,
  siteId: string,
  input: ConnectInput,
  fetch: FetchLike = safeFetch,
): Promise<ConnectResult> {
  const [site] = await db.select().from(sites).where(eq(sites.id, siteId));
  if (!site) return { ok: false, error: "Site not found." };
  if (await hasLiveShopifyLink(db, siteId)) return { ok: false, error: SHOPIFY_FIRST_MESSAGE };
  const typed = normalizeWpUrl(input.wpUrl, site);
  if (!typed) return { ok: false, error: wrongHostMessage(site.domain) };
  if (typed === "subfolder") return { ok: false, error: SUBFOLDER_MESSAGE };
  const wpUser = input.wpUser.trim();
  const password = input.appPassword.trim();
  if (wpUser === "" || password === "") {
    return { ok: false, error: "Enter your WordPress username and application password." };
  }
  // Before any password is sent: follow a www / non-www redirect to the site's real address.
  const wpUrl = await settleWpUrl(typed, fetch);

  let status: ConnectionStatus;
  try {
    const client = wpClient({ wpUrl, wpUser, password }, fetch);
    const inspected = await inspect(client);
    if (!inspected) return { ok: false, error: CAPABILITY_MESSAGE };
    status = inspected;
    // A test read: HUI must be able to see raw post content, or no content change can work.
    const posts = await client.get("/wp/v2/posts", { context: "edit", per_page: 1, _fields: "id,content" });
    if (!Array.isArray(posts)) return { ok: false, error: "HUI couldn't read posts from WordPress." };
    const first = posts[0] as { content?: { raw?: unknown } } | undefined;
    if (first !== undefined && typeof first?.content?.raw !== "string") {
      return { ok: false, error: "HUI couldn't read post content from WordPress." };
    }
  } catch (err) {
    return { ok: false, error: sanitizeError(connectError(err), [password]) };
  }

  const stored = input.rotate ? (await rotateDeliveredPassword(wpUrl, wpUser, password, fetch)).password : password;
  const values = {
    platform: "wordpress" as const,
    status: "active" as const,
    // A site whose Shopify link was cut keeps no trace of the store on its WordPress row.
    shopDomain: null,
    wpUrl,
    wpUser,
    secretEnc: encryptSecret(stored, SECRET_CONTEXT.wpPassword(siteId)),
    pluginVersion: status.pluginVersion,
    seoPlugin: status.seoPlugin,
    capabilities: capabilitiesFor(status),
    lastCheckedAt: new Date(),
    lastError: null,
  };
  const written = await db
    .insert(connections)
    .values({ siteId, ...values })
    .onConflictDoUpdate({
      target: connections.siteId,
      set: values,
      // Checked again in the write: a Shopify link made meanwhile (another tab) is kept.
      setWhere: sql`not (${connections.platform} = 'shopify' and ${connections.status} <> 'disconnected')`,
    })
    .returning({ siteId: connections.siteId });
  if (written.length === 0) return { ok: false, error: SHOPIFY_FIRST_MESSAGE };
  const pluginInstalled = status.pluginVersion !== null;
  return { ok: true, pluginInstalled, message: pluginInstalled ? pluginNote(status.pluginVersion) : PLUGIN_MISSING_MESSAGE };
}

/**
 * Re-reads the user and `/hui/v1/status` and recomputes `capabilities` (plugin updated, user
 * demoted, a real robots.txt added); for a Shopify site, the store's name and primary domain
 * (`refreshShopifyConnection`). Called before a proposal run. A rejected login or lost
 * capabilities mark the connection broken; an unreachable WordPress leaves it as it was.
 * Returns the summary afterwards, or null when the site has no connection.
 */
export async function refreshConnection(
  db: Db,
  siteId: string,
  fetch: FetchLike = safeFetch,
): Promise<ConnectionSummary | null> {
  const [row] = await db.select().from(connections).where(eq(connections.siteId, siteId));
  if (!row) return null;
  if (row.platform === "shopify" && row.status === "active") {
    // Dynamic on purpose: a static import would make a cycle (shopify-installation imports this module).
    const { refreshShopifyConnection } = await import("./shopify-installation");
    await refreshShopifyConnection(db, siteId, fetch);
    return getConnectionSummary(db, siteId);
  }
  if (row.platform !== "wordpress" || row.status !== "active") return getConnectionSummary(db, siteId);
  let password: string;
  try {
    password = decryptSecret(row.secretEnc, SECRET_CONTEXT.wpPassword(siteId));
  } catch {
    await markConnectionError(db, siteId, "HUI couldn't read the saved WordPress password. Connect WordPress again.");
    return getConnectionSummary(db, siteId);
  }
  try {
    const status = await inspect(wpClient({ wpUrl: row.wpUrl, wpUser: row.wpUser, password }, fetch));
    if (!status) {
      await markConnectionError(db, siteId, CAPABILITY_MESSAGE);
    } else {
      await db
        .update(connections)
        .set({
          pluginVersion: status.pluginVersion,
          seoPlugin: status.seoPlugin,
          capabilities: capabilitiesFor(status),
          lastCheckedAt: new Date(),
        })
        .where(eq(connections.siteId, siteId));
    }
  } catch (err) {
    if (err instanceof ConnectorError && err.authFailed) {
      await markConnectionError(db, siteId, AUTH_MESSAGE);
    } else if (!(err instanceof ConnectorError)) {
      throw err;
    }
    // Anything else (WordPress down, a redirect): keep the last known capabilities.
  }
  return getConnectionSummary(db, siteId);
}

/** True when the site is linked to a Shopify store (working or broken, not disconnected). */
export async function hasLiveShopifyLink(db: Db, siteId: string): Promise<boolean> {
  const [row] = await db
    .select({ platform: connections.platform, status: connections.status })
    .from(connections)
    .where(eq(connections.siteId, siteId));
  return row?.platform === "shopify" && row.status !== "disconnected";
}

/** The store a site is linked to (working or broken, not disconnected); null when none. */
export async function liveShopifyDomain(db: Db, siteId: string): Promise<string | null> {
  if (!isUuid(siteId)) return null;
  const [row] = await db
    .select({ platform: connections.platform, status: connections.status, shopDomain: connections.shopDomain })
    .from(connections)
    .where(eq(connections.siteId, siteId));
  return row?.platform === "shopify" && row.status !== "disconnected" && row.shopDomain ? row.shopDomain : null;
}

/**
 * Keeps the row (so Settings can show it was connected) but destroys the stored password.
 * Only a WordPress row: a Shopify link is cut by `unlinkShopifyStore`.
 */
export async function disconnectWordPress(db: Db, siteId: string): Promise<void> {
  await db
    .update(connections)
    .set({ status: "disconnected", secretEnc: "", capabilities: [], lastError: null })
    .where(and(eq(connections.siteId, siteId), eq(connections.platform, "wordpress")));
}

/** The account's plan as the site's store sees it (database only, nothing asked of Shopify). */
async function storePlan(db: Db, siteId: string, shopDomain: string): Promise<ShopifyStorePlan> {
  const none: ShopifyStorePlan = { state: "none", tier: null, interval: null, billingShopName: null, test: false };
  const [site] = await db.select({ accountId: sites.accountId }).from(sites).where(eq(sites.id, siteId));
  if (!site) return none;
  const [shopify, tests] = await Promise.all([getShopifyAccountPlan(db, site.accountId), shopifyTestStores(db, site.accountId)]);
  const own = shopify !== null && shopDomain !== "" && shopify.billing.shopDomain === shopDomain;
  const test = own ? undefined : tests.find((s) => s.siteId === siteId);
  if (test) {
    // A second test charge of an account whose plan is another store's has no plan of its own beside it.
    const beside = shopify ? (shopify.billing.test ? null : "shopify") : "other";
    return { state: "billing", tier: test.plan, interval: test.interval, billingShopName: test.shopName || test.shopDomain, test: true, ...(beside ? { besidePlan: beside } : {}) };
  }
  if (shopify && (own || !shopify.billing.test)) {
    const { billing } = shopify;
    return {
      state: own ? "billing" : "covered",
      tier: billing.plan,
      interval: billing.interval,
      billingShopName: billing.shopName || billing.shopDomain || "another store",
      test: billing.test,
      ...(own && billing.source === "remainder" && !shopify.others.some((o) => o.source === "store" && o.shopDomain === shopDomain) ? { paidTimeOnly: true } : {}),
      ...(own && shopify.changesTo ? { paidUntil: billing.endsAt ?? shopify.changesTo.on } : {}),
    };
  }
  // The rule the writes themselves follow.
  const block = await shopifyWriteBlock(db, siteId);
  if (block === null) return { ...none, state: "not_needed" };
  const sub = block === "move_from_stripe" ? await currentAccessSubscription(db, site.accountId) : null;
  return sub ? { state: "move_from_stripe", tier: sub.plan, interval: sub.interval, billingShopName: null, test: false } : none;
}

export async function getConnectionSummary(db: Db, siteId: string): Promise<ConnectionSummary | null> {
  const [row] = await db.select().from(connections).where(eq(connections.siteId, siteId));
  if (!row) return null;
  if (row.platform === "shopify") {
    const shopDomain = row.shopDomain ?? "";
    const [install] = shopDomain
      ? await db.select({ shopName: shopifyInstallations.shopName }).from(shopifyInstallations).where(eq(shopifyInstallations.shopDomain, shopDomain))
      : [];
    const [settings] = await db
      .select({ saved: sql<boolean>`${siteSettings.storefrontPasswordEnc} is not null` })
      .from(siteSettings)
      .where(eq(siteSettings.siteId, siteId));
    return {
      platform: "shopify",
      status: row.status,
      shopDomain,
      shopName: install?.shopName ?? null,
      capabilities: row.capabilities,
      lastCheckedAt: row.lastCheckedAt,
      lastError: row.lastError,
      note: null,
      plan: await storePlan(db, siteId, shopDomain),
      storefrontPasswordSaved: settings?.saved === true,
    };
  }
  return {
    platform: "wordpress",
    status: row.status,
    wpUrl: row.wpUrl,
    wpUser: row.wpUser,
    pluginInstalled: row.pluginVersion !== null,
    pluginVersion: row.pluginVersion,
    seoPlugin: row.seoPlugin,
    capabilities: row.capabilities,
    lastCheckedAt: row.lastCheckedAt,
    lastError: row.lastError,
    note: row.status === "disconnected" ? null : pluginNote(row.pluginVersion),
  };
}

/** The platform a site's connection row is on (WordPress when it has none): for copy when no connector could be built. */
export async function connectionPlatform(db: Db, siteId: string): Promise<WritePlatform> {
  const [row] = await db.select({ platform: connections.platform }).from(connections).where(eq(connections.siteId, siteId));
  return row?.platform === "shopify" ? "shopify" : "wordpress";
}

/**
 * What a site's stored errors must be scrubbed of: the WordPress password (and its Basic-auth form),
 * or, for a Shopify site, the store's access and refresh tokens.
 */
export async function secretsFor(db: Db, siteId: string): Promise<string[]> {
  const [row] = await db.select().from(connections).where(eq(connections.siteId, siteId));
  if (!row) return [];
  if (row.platform === "shopify") {
    if (!row.shopDomain) return [];
    const [install] = await db.select().from(shopifyInstallations).where(eq(shopifyInstallations.shopDomain, row.shopDomain));
    if (!install) return [];
    const out: string[] = [];
    for (const [enc, context] of [
      [install.accessEnc, SECRET_CONTEXT.shopifyAccessToken(install.shopDomain)],
      [install.refreshEnc, SECRET_CONTEXT.shopifyRefreshToken(install.shopDomain)],
    ] as const) {
      if (!enc) continue;
      try {
        out.push(decryptSecret(enc, context));
      } catch {
        // Nothing to scrub against for this one.
      }
    }
    return out;
  }
  if (!row.secretEnc) return [];
  try {
    const password = decryptSecret(row.secretEnc, SECRET_CONTEXT.wpPassword(siteId));
    return [password, Buffer.from(`${row.wpUser}:${password}`, "utf8").toString("base64")];
  } catch {
    return [];
  }
}

/** Marks an active connection as broken. The message is scrubbed of the site's secrets before it is stored. */
export async function markConnectionError(db: Db, siteId: string, message: string): Promise<void> {
  const [row] = await db.select().from(connections).where(eq(connections.siteId, siteId));
  if (!row || row.status === "disconnected") return;
  const platform: WritePlatform = row.platform === "shopify" ? "shopify" : "wordpress";
  const lastError = sanitizeError(message, await secretsFor(db, siteId)).replace(/\s+/g, " ").trim().slice(0, MAX_ERROR_LENGTH);
  await db
    .update(connections)
    .set({ status: "error", lastError: lastError || connectionStoppedMessage(platform), lastCheckedAt: new Date() })
    .where(eq(connections.siteId, siteId));
}
