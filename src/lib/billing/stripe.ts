import Stripe from "stripe";

let client: Stripe | undefined;

/** True when a Stripe secret key is set (read on every call, never at import). Without it the pricing page offers the waitlist instead of Checkout. */
export function isBillingConfigured(): boolean {
  return Boolean(process.env.STRIPE_SECRET_KEY);
}

/**
 * Lazy singleton. The key is read on first use so importing never requires it. Stripe calls run
 * inside DB transactions (advisory locks), so a request fails after 15 s instead of the SDK's 80 s,
 * with two retries for network errors (the SDK adds idempotency keys to retried POSTs).
 */
export function getStripe(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error("Billing is not configured");
  client ??= new Stripe(key, { apiVersion: "2026-11-18.endive", timeout: 15_000, maxNetworkRetries: 2 });
  return client;
}

const TTL_MS = 10 * 60 * 1000;
let cache: { at: number; ids: Record<string, string> } | undefined;

/**
 * Active Price ids by lookup key (one list call, cached in memory for 10 minutes).
 * Throws an error naming the first key Stripe has no active price for, so a missing catalog fails loudly.
 */
export async function getPriceIdsByLookupKey(keys: string[]): Promise<Record<string, string>> {
  const fresh = cache !== undefined && Date.now() - cache.at < TTL_MS;
  if (!fresh || !keys.every((k) => k in cache!.ids)) {
    const list = await getStripe().prices.list({ lookup_keys: keys, active: true, limit: 100 });
    const ids = fresh ? { ...cache!.ids } : {};
    for (const p of list.data) if (p.lookup_key) ids[p.lookup_key] = p.id;
    cache = { at: fresh ? cache!.at : Date.now(), ids };
  }
  const ids = cache!.ids;
  const missing = keys.find((k) => !(k in ids));
  if (missing) throw new Error(`No active Stripe price with lookup key ${missing}. Run pnpm stripe:setup.`);
  return Object.fromEntries(keys.map((k) => [k, ids[k]]));
}
