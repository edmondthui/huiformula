import type Stripe from "stripe";
import { EXTRA_SITE_CENTS, PLANS, lookupKey, type Interval, type PlanId } from "./plans";

/** The slice of the Stripe client the setup needs (lets tests pass an in-memory fake). */
export type CatalogStripe = {
  products: {
    search(p: { query: string }): Promise<{ data: Stripe.Product[] }>;
    create(p: Stripe.ProductCreateParams): Promise<Stripe.Product>;
  };
  prices: {
    list(p: { lookup_keys: string[]; active: true }): Promise<{ data: Stripe.Price[] }>;
    create(p: Stripe.PriceCreateParams): Promise<Stripe.Price>;
  };
  coupons: {
    retrieve(id: string): Promise<Stripe.Coupon>;
    create(p: Stripe.CouponCreateParams): Promise<Stripe.Coupon>;
  };
};

const PRODUCTS: { key: PlanId | "agency_extra_site"; name: string; month: number; year: number }[] = [
  ...(["starter", "pro", "agency"] as const).map((id) => ({
    key: id, name: PLANS[id].name, month: PLANS[id].monthlyCents, year: PLANS[id].annualCents,
  })),
  { key: "agency_extra_site", name: "Agency extra site", month: EXTRA_SITE_CENTS.month, year: EXTRA_SITE_CENTS.year },
];

/** Idempotent: finds or creates products, prices (by lookup key) and the founding coupon. Returns lookup key -> price id. */
export async function setupCatalog(stripe: CatalogStripe): Promise<{ priceIds: Record<string, string>; created: number }> {
  let created = 0;
  const priceIds: Record<string, string> = {};
  const productIds: Record<string, string> = {};

  for (const p of PRODUCTS) {
    const found = await stripe.products.search({ query: `metadata['hui_product']:'${p.key}'` });
    let id = found.data[0]?.id;
    if (!id) {
      id = (await stripe.products.create({ name: p.name, metadata: { hui_product: p.key } })).id;
      created++;
    }
    productIds[p.key] = id;

    for (const interval of ["month", "year"] as Interval[]) {
      const key = lookupKey(p.key, interval);
      const existing = await stripe.prices.list({ lookup_keys: [key], active: true });
      if (existing.data[0]) {
        priceIds[key] = existing.data[0].id;
        continue;
      }
      const price = await stripe.prices.create({
        product: id,
        currency: "usd",
        unit_amount: p[interval],
        lookup_key: key,
        transfer_lookup_key: false,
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
