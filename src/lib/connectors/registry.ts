/**
 * Picks the connector for a site: its active WordPress connection, its active Shopify connection
 * whose installation is active, else the manual connector.
 */
import { and, eq } from "drizzle-orm";
import { readBody } from "@/lib/crawl/read-body";
import { safeFetch, type FetchLike } from "@/lib/crawl/safe-fetch";
import { canonicalizeLink, isSameSite } from "@/lib/crawl/url";
import { decryptAndUpgrade, SECRET_CONTEXT } from "@/lib/crypto/secrets";
import type { Db } from "@/lib/db/client";
import { connections, shopifyInstallations } from "@/lib/db/schema";
import { SITE_WIDE } from "@/lib/queue/types";
import { markConnectionError } from "./connections";
import { manualConnector } from "./manual";
import { shopifyConnector } from "./shopify";
import { parseScopes } from "./shopify-oauth";
import { shopifyStoreClient } from "./shopify-tokens";
import type { Connector } from "./types";
import { wordpressConnector } from "./wordpress";
import { CONNECTOR_USER_AGENT } from "./wp-client";

const PAGE_TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 5;
/** Bodies are streamed and cut off here: a bigger page is refused without being held in memory whole. */
const MAX_PAGE_BYTES = 5_000_000;

/**
 * Loads a live page for the manual connector: same-site redirects followed by hand (each hop
 * through `fetch`), null for 404/410, and a throw for anything else that isn't a page.
 */
export function livePageFetcher(fetch: FetchLike = safeFetch): (url: string) => Promise<string | null> {
  return async (url) => {
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await fetch(current, {
        redirect: "manual",
        signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
        headers: { "User-Agent": CONNECTOR_USER_AGENT, Accept: "text/html,application/xhtml+xml,*/*;q=0.5" },
      });
      if (res.status >= 300 && res.status < 400) {
        const next = canonicalizeLink(res.headers.get("location") ?? "", current);
        if (next === null || !isSameSite(next, url)) throw new Error("redirected off-site");
        current = next;
        continue;
      }
      if (res.status === 404 || res.status === 410) return null;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { text, truncated } = await readBody(res, MAX_PAGE_BYTES);
      if (truncated) throw new Error("page too large");
      return text;
    }
    throw new Error("too many redirects");
  };
}

export async function connectorForSite(db: Db, siteId: string, fetch: FetchLike = safeFetch): Promise<Connector> {
  const manual = () => manualConnector(livePageFetcher(fetch));
  const [row] = await db.select().from(connections).where(eq(connections.siteId, siteId));
  if (!row || row.status !== "active") return manual();
  if (row.platform === "shopify") {
    const shopDomain = row.shopDomain;
    if (!shopDomain) return manual();
    const [install] = await db.select().from(shopifyInstallations).where(eq(shopifyInstallations.shopDomain, shopDomain));
    if (!install || install.status !== "active") return manual();
    return shopifyConnector(
      {
        shopDomain,
        primaryHost: install.shopPrimaryHost ?? shopDomain,
        shopName: install.shopName ?? shopDomain,
        scopes: parseScopes(install.scopes ?? ""),
        capabilities: row.capabilities,
      },
      // Tokens come from the token store; a 401 Shopify keeps giving after a refresh marks the store.
      shopifyStoreClient(db, shopDomain, { fetch }),
    );
  }
  if (row.platform !== "wordpress") return manual();
  let opened: { plain: string; upgraded: string | null };
  try {
    opened = decryptAndUpgrade(row.secretEnc, SECRET_CONTEXT.wpPassword(siteId));
  } catch {
    await markConnectionError(db, siteId, "HUI couldn't read the saved WordPress password. Connect WordPress again.");
    return manual();
  }
  const password = opened.plain;
  if (opened.upgraded) {
    // Lazy re-encryption (legacy v1 or an old key): only if the row still holds what was read.
    await db
      .update(connections)
      .set({ secretEnc: opened.upgraded })
      .where(and(eq(connections.siteId, siteId), eq(connections.secretEnc, row.secretEnc)));
  }
  return wordpressConnector(
    {
      wpUrl: row.wpUrl,
      wpUser: row.wpUser,
      password,
      seoPlugin: row.seoPlugin,
      pluginVersion: row.pluginVersion,
      // Site-wide types are only ever in `capabilities` for a user who can manage options.
      canManageOptions: row.capabilities.some((type) => SITE_WIDE.includes(type)),
      capabilities: row.capabilities,
    },
    fetch,
  );
}
