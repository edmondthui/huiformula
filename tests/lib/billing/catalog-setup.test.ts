import { describe, expect, it } from "vitest";
import { setupCatalog, type CatalogStripe } from "@/lib/billing/catalog-setup";

type P = { id: string; metadata: Record<string, string>; name: string; active?: boolean };
type Pr = { id: string; lookup_key: string; unit_amount: number; product: string; recurring: { interval: string }; tax_behavior: string; transfer_lookup_key?: boolean; currency: string };

function fake() {
  const products: P[] = [];
  const prices: Pr[] = [];
  const coupons: Record<string, Record<string, unknown>> = {};
  let n = 0;
  const client: CatalogStripe = {
    products: {
      list: async ({ limit, starting_after }) => {
        const start = starting_after ? products.findIndex((p) => p.id === starting_after) + 1 : 0;
        return { data: products.slice(start, start + limit) as never, has_more: start + limit < products.length };
      },
      create: async (params) => {
        const p = { id: `prod_${++n}`, name: params.name, metadata: (params.metadata ?? {}) as Record<string, string> };
        products.push(p);
        return p as never;
      },
    },
    prices: {
      list: async ({ lookup_keys }) => ({ data: prices.filter((p) => lookup_keys.includes(p.lookup_key)) as never }),
      create: async (params) => {
        const p = { id: `price_${++n}`, ...params } as unknown as Pr;
        prices.push(p);
        return p as never;
      },
    },
    coupons: {
      retrieve: async (id) => {
        if (!coupons[id]) throw Object.assign(new Error("missing"), { code: "resource_missing" });
        return coupons[id] as never;
      },
      create: async (params) => {
        coupons[params.id!] = params as never;
        return params as never;
      },
    },
  };
  return { client, products, prices, coupons };
}

describe("setupCatalog", () => {
  it("creates the catalog once and is idempotent", async () => {
    const f = fake();
    const first = await setupCatalog(f.client);
    expect(f.products).toHaveLength(4);
    expect(f.prices).toHaveLength(8);
    const byKey = Object.fromEntries(f.prices.map((p) => [p.lookup_key, p]));
    expect(Object.keys(byKey).sort()).toEqual([
      "hui_agency_annual", "hui_agency_extra_site_annual", "hui_agency_extra_site_monthly", "hui_agency_monthly",
      "hui_pro_annual", "hui_pro_monthly", "hui_starter_annual", "hui_starter_monthly",
    ]);
    expect(byKey.hui_starter_monthly.unit_amount).toBe(4900);
    expect(byKey.hui_agency_annual.unit_amount).toBe(279000);
    expect(byKey.hui_agency_extra_site_annual.unit_amount).toBe(19000);
    expect(byKey.hui_pro_annual.recurring.interval).toBe("year");
    expect(byKey.hui_pro_monthly.tax_behavior).toBe("exclusive");
    expect(byKey.hui_pro_monthly.transfer_lookup_key).toBe(false);
    const c = f.coupons["founding-agency"] as { percent_off: number; duration: string; max_redemptions: number; applies_to: { products: string[] } };
    expect(c.percent_off).toBe(30);
    expect(c.duration).toBe("forever");
    expect(c.max_redemptions).toBe(50);
    expect(c.applies_to.products).toHaveLength(2);
    expect(first.created).toBe(4 + 8 + 1);

    const second = await setupCatalog(f.client);
    expect(second.created).toBe(0);
    expect(f.products).toHaveLength(4);
    expect(f.prices).toHaveLength(8);
    expect(Object.keys(second.priceIds)).toHaveLength(8);
  });

  it("finds existing products past the first page and archived ones (no search lag)", async () => {
    const f = fake();
    for (let i = 0; i < 150; i++) f.products.push({ id: `other_${i}`, name: "x", metadata: {} });
    f.products.push({ id: "prod_old", name: "Starter", metadata: { hui_product: "starter" }, active: false });
    f.products.push({ id: "prod_pro", name: "Pro", metadata: { hui_product: "pro" } });
    const r = await setupCatalog(f.client);
    expect(f.products.filter((p) => p.metadata.hui_product)).toHaveLength(4);
    expect(f.prices.find((p) => p.lookup_key === "hui_starter_monthly")!.product).toBe("prod_old");
    expect(f.prices.find((p) => p.lookup_key === "hui_pro_monthly")!.product).toBe("prod_pro");
    expect(r.created).toBe(2 + 8 + 1);
  });
});
