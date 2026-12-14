import type Stripe from "stripe";
import { EXTRA_SITE_CENTS, PLANS, lookupKey, type Interval, type PlanId } from "./plans";

/** The slice of the Stripe client the setup needs (lets tests pass an in-memory fake). */
export type CatalogStripe = {
  products: {
    list(p: { limit: number; starting_after?: string }): Promise<{ data: Stripe.Product[]; has_more: boolean }>;
    create(p: Stripe.ProductCreateParams): Promise<Stripe.Product>;
    update(id: string, p: { active: boolean }): Promise<Stripe.Product>;
  };
  prices: {
    /** No `active` filter: Stripe then returns active and inactive prices, and an inactive one still holds its lookup key. */
    list(p: { lookup_keys: string[] }): Promise<{ data: Stripe.Price[] }>;
    create(p: Stripe.PriceCreateParams): Promise<Stripe.Price>;
    update(id: string, p: { active: boolean }): Promise<Stripe.Price>;
  };
  coupons: {
    retrieve(id: string): Promise<Stripe.Coupon>;
    create(p: Stripe.CouponCreateParams): Promise<Stripe.Coupon>;
  };
};

/**
 * Strongly consistent lookup (products.search lags by about a minute): pages through products.list, which returns
 * active and archived products alike, so an archived one is reused instead of re-created. Active wins over archived.
 */
async function findProduct(stripe: CatalogStripe, key: string): Promise<{ id: string; archived: boolean } | undefined> {
  let archived: string | undefined;
  let after: string | undefined;
  for (;;) {
    const page = await stripe.products.list({ limit: 100, ...(after ? { starting_after: after } : {}) });
    for (const p of page.data) {
      if (p.metadata?.hui_product !== key) continue;
      if (p.active !== false) return { id: p.id, archived: false };
      archived ??= p.id;
    }
    if (!page.has_more || page.data.length === 0) return archived ? { id: archived, archived: true } : undefined;
    after = page.data[page.data.length - 1].id;
  }
}

const PRODUCTS: { key: PlanId | "agency_extra_site"; name: string; month: number; year: number }[] = [
  ...(["starter", "pro", "agency"] as const).map((id) => ({
    key: id, name: PLANS[id].name, month: PLANS[id].monthlyCents, year: PLANS[id].annualCents,
  })),
  { key: "agency_extra_site", name: "Agency extra site", month: EXTRA_SITE_CENTS.month, year: EXTRA_SITE_CENTS.year },
];

const dollars = (cents: number | null) => (cents === null ? "no amount" : `$${(cents / 100).toLocaleString("en-US")}`);

/** "found -> wanted" when an existing price differs in amount, currency or interval; null when it matches. */
function mismatch(price: Stripe.Price, want: { cents: number; interval: Interval }): string | null {
  if (price.unit_amount === want.cents && price.currency === "usd" && price.recurring?.interval === want.interval) return null;
  const got = `${dollars(price.unit_amount)} ${price.currency.toUpperCase()}/${price.recurring?.interval ?? "one-time"}`;
  return `${got} -> ${dollars(want.cents)} USD/${want.interval}`;
}

/**
 * Idempotent: finds or creates products, prices (by lookup key) and the founding coupon. Returns lookup key -> price id.
 * An archived product is reactivated. A price holding our key with the wrong amount, currency or interval is never
 * reused: the correct price is created and takes the key over. A matching price that was deactivated is reactivated.
 * `log` gets one line per product or key that was reactivated or moved.
 */
export async function setupCatalog(
  stripe: CatalogStripe,
  log: (line: string) => void = console.log,
): Promise<{ priceIds: Record<string, string>; created: number }> {
  let created = 0;
  const priceIds: Record<string, string> = {};
  const productIds: Record<string, string> = {};

  for (const p of PRODUCTS) {
    const found = await findProduct(stripe, p.key);
    let id = found?.id;
    if (found?.archived) {
      await stripe.products.update(found.id, { active: true });
      log(`Product ${p.key} (${found.id}) was archived: reactivated.`);
    }
    if (!id) {
      id = (await stripe.products.create({ name: p.name, metadata: { hui_product: p.key } })).id;
      created++;
    }
    productIds[p.key] = id;

    for (const interval of ["month", "year"] as Interval[]) {
      const key = lookupKey(p.key, interval);
      const holders = (await stripe.prices.list({ lookup_keys: [key] })).data;
      // Stripe allows one price per key, so there is normally one; prefer an active one anyway.
      const existing = holders.find((h) => h.active !== false) ?? holders[0];
      if (existing) {
        const diff = mismatch(existing, { cents: p[interval], interval });
        if (!diff) {
          if (existing.active === false) {
            await stripe.prices.update(existing.id, { active: true });
            log(`Price ${key} (${existing.id}) was inactive: reactivated.`);
          }
          priceIds[key] = existing.id;
          continue;
        }
        log(`Price ${key} moved off ${existing.id}: ${diff}.`);
      }
      const price = await stripe.prices.create({
        product: id,
        currency: "usd",
        unit_amount: p[interval],
        lookup_key: key,
        // Only take the key over from a price just found wrong; a fresh create must fail loudly if the key is taken.
        transfer_lookup_key: Boolean(existing),
        recurring: { interval },
        tax_behavior: "exclusive",
      });
      priceIds[key] = price.id;
      created++;
    }
  }

  try {
    await stripe.coupons.retrieve("founding-agency");
  } catch (err) {
    if ((err as { code?: string }).code !== "resource_missing") throw err;
    await stripe.coupons.create({
      id: "founding-agency",
      name: "Founding Agency",
      percent_off: 30,
      duration: "forever",
      max_redemptions: 50,
      applies_to: { products: [productIds.agency, productIds.agency_extra_site] },
    });
    created++;
  }
  return { priceIds, created };
}
