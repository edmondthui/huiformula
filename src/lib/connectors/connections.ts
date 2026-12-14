/**
 * A site's WordPress connection: checking it, storing it (password encrypted), and reporting
 * on it without the secret.
 */
import { eq } from "drizzle-orm";
import { sanitizeError } from "@/lib/ai/providers";
import { safeFetch, type FetchLike } from "@/lib/crawl/safe-fetch";
import { decryptSecret, encryptSecret } from "@/lib/crypto/secrets";
import type { Db } from "@/lib/db/client";
import { connections, sites } from "@/lib/db/schema";
import type { ChangeType } from "@/lib/queue/types";
import { ConnectorError } from "./types";
import { capabilitiesFor, type SeoPlugin } from "./wordpress";
import { AUTH_MESSAGE, wpClient, WpError } from "./wp-client";

export const CAPABILITY_MESSAGE =
  "That WordPress user can't edit posts and pages. Use an Administrator or Editor account.";
export const PLUGIN_MISSING_MESSAGE =
  "Connected. Install the HUI Connector plugin to let HUI change SEO titles, descriptions, canonicals, schema and redirects.";
export const SUBFOLDER_MESSAGE =
  "HUI can't connect to WordPress installed in a subfolder yet. Use a site where WordPress runs at the main address.";
export const wrongHostMessage = (domain: string) =>
  `That address isn't this site. Use the WordPress address for ${domain}.`;

const REQUIRED_CAPS = ["edit_posts", "edit_pages", "edit_others_posts"];
const SEO_PLUGINS: SeoPlugin[] = ["yoast", "rankmath", "aioseo", "none"];
const MAX_ERROR_LENGTH = 300;

export interface ConnectInput {
  wpUrl: string;
  wpUser: string;
  appPassword: string;
}

export type ConnectResult =
  | { ok: true; pluginInstalled: boolean; /** Set when there is something the owner should do next. */ message: string | null }
  | { ok: false; error: string };

export interface ConnectionSummary {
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
}

export interface PluginStatus {
  pluginVersion: string | null;
  seoPlugin: SeoPlugin | null;
  canManageOptions: boolean;
}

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

/** Reads `/hui/v1/status`. A missing route (or a reply that isn't the plugin's) means "not installed". */
export async function readPluginStatus(client: ReturnType<typeof wpClient>): Promise<PluginStatus> {
  const none: PluginStatus = { pluginVersion: null, seoPlugin: null, canManageOptions: false };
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
  const wpUrl = normalizeWpUrl(input.wpUrl, site);
  if (!wpUrl) return { ok: false, error: wrongHostMessage(site.domain) };
  if (wpUrl === "subfolder") return { ok: false, error: SUBFOLDER_MESSAGE };
  const wpUser = input.wpUser.trim();
  const password = input.appPassword.trim();
  if (wpUser === "" || password === "") {
    return { ok: false, error: "Enter your WordPress username and application password." };
  }

  let status: PluginStatus;
  try {
    const client = wpClient({ wpUrl, wpUser, password }, fetch);
    const me = await client.get("/wp/v2/users/me", { context: "edit" });
    const caps = (typeof me === "object" && me !== null ? (me as Record<string, unknown>).capabilities : null) as
      | Record<string, unknown>
      | null
      | undefined;
    if (!caps || typeof caps !== "object" || !REQUIRED_CAPS.every((cap) => caps[cap] === true)) {
      return { ok: false, error: CAPABILITY_MESSAGE };
    }
    status = await readPluginStatus(client);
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

  const values = {
    platform: "wordpress" as const,
    status: "active" as const,
    wpUrl,
    wpUser,
    secretEnc: encryptSecret(password),
    pluginVersion: status.pluginVersion,
    seoPlugin: status.seoPlugin,
    capabilities: capabilitiesFor(status),
    lastCheckedAt: new Date(),
    lastError: null,
  };
  await db
    .insert(connections)
    .values({ siteId, ...values })
    .onConflictDoUpdate({ target: connections.siteId, set: values });
  const pluginInstalled = status.pluginVersion !== null;
  return { ok: true, pluginInstalled, message: pluginInstalled ? null : PLUGIN_MISSING_MESSAGE };
}

/** Keeps the row (so Settings can show it was connected) but destroys the stored password. */
export async function disconnectWordPress(db: Db, siteId: string): Promise<void> {
  await db
    .update(connections)
    .set({ status: "disconnected", secretEnc: "", capabilities: [], lastError: null })
    .where(eq(connections.siteId, siteId));
}

export async function getConnectionSummary(db: Db, siteId: string): Promise<ConnectionSummary | null> {
  const [row] = await db.select().from(connections).where(eq(connections.siteId, siteId));
  if (!row) return null;
  return {
    platform: row.platform,
    status: row.status,
    wpUrl: row.wpUrl,
    wpUser: row.wpUser,
    pluginInstalled: row.pluginVersion !== null,
    pluginVersion: row.pluginVersion,
    seoPlugin: row.seoPlugin,
    capabilities: row.capabilities,
    lastCheckedAt: row.lastCheckedAt,
    lastError: row.lastError,
  };
}

/** Marks an active connection as broken. The message is scrubbed of the password before it is stored. */
export async function markConnectionError(db: Db, siteId: string, message: string): Promise<void> {
  const [row] = await db.select().from(connections).where(eq(connections.siteId, siteId));
  if (!row || row.status === "disconnected") return;
  const secrets: string[] = [];
  try {
    const password = decryptSecret(row.secretEnc);
    secrets.push(password, Buffer.from(`${row.wpUser}:${password}`, "utf8").toString("base64"));
  } catch {
    // Nothing to scrub against; the message is still length-limited below.
  }
  const lastError = sanitizeError(message, secrets).replace(/\s+/g, " ").trim().slice(0, MAX_ERROR_LENGTH);
  await db
    .update(connections)
    .set({ status: "error", lastError: lastError || "The WordPress connection stopped working.", lastCheckedAt: new Date() })
    .where(eq(connections.siteId, siteId));
}
