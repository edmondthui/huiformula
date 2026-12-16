import { afterEach, describe, expect, it, vi } from "vitest";
import { missingShopifyEnv, SHOPIFY_ENV, warnShopifyEnvOnce } from "@/lib/connectors/shopify-env";
import { WORKER_ENV } from "../../../trigger.config";

const FULL = {
  SHOPIFY_CLIENT_ID: "client-id",
  SHOPIFY_CLIENT_SECRET: "shpss_secret_value",
  SHOPIFY_APP_HANDLE: "hui-seo",
  SHOPIFY_APP_LISTING_URL: "https://apps.shopify.com/hui-seo",
  SHOPIFY_PARTNER_ORG_ID: "5401113",
  SHOPIFY_PARTNER_APP_ID: "7654321",
  SHOPIFY_PARTNER_API_TOKEN: "prtapi_secret_value",
};

afterEach(() => vi.restoreAllMocks());

describe("Shopify environment check", () => {
  it("names all seven variables", () => {
    expect([...SHOPIFY_ENV].sort()).toEqual(Object.keys(FULL).sort());
  });

  it("nothing is missing when Shopify isn't set up at all, or is set up in full", () => {
    expect(missingShopifyEnv({})).toEqual([]);
    expect(missingShopifyEnv(FULL)).toEqual([]);
    // The listing URL stays empty until the App Store approves the app.
    expect(missingShopifyEnv({ ...FULL, SHOPIFY_APP_LISTING_URL: "" })).toEqual([]);
  });

  it("a half-configured app names what is missing, the app handle included", () => {
    expect(missingShopifyEnv({ ...FULL, SHOPIFY_APP_HANDLE: " " })).toEqual(["SHOPIFY_APP_HANDLE"]);
    expect(missingShopifyEnv({ SHOPIFY_CLIENT_ID: "x", SHOPIFY_CLIENT_SECRET: "y" })).toEqual([
      "SHOPIFY_APP_HANDLE",
      "SHOPIFY_PARTNER_ORG_ID",
      "SHOPIFY_PARTNER_APP_ID",
      "SHOPIFY_PARTNER_API_TOKEN",
    ]);
  });

  it("warns once per process, by variable name only, never a value", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const env = { ...FULL, SHOPIFY_APP_HANDLE: "" };
    warnShopifyEnvOnce(env, "web");
    warnShopifyEnvOnce(env, "web");
    expect(warn).toHaveBeenCalledTimes(1);
    const line = warn.mock.calls[0].join(" ");
    expect(line).toContain("SHOPIFY_APP_HANDLE");
    for (const v of Object.values(FULL)) expect(line).not.toContain(v);
  });

  it("the worker gets every Shopify variable it uses (token refresh and the plan sweep), not the listing URL", () => {
    for (const name of SHOPIFY_ENV.filter((n) => n !== "SHOPIFY_APP_LISTING_URL")) expect(WORKER_ENV).toContain(name);
    expect(WORKER_ENV).not.toContain("SHOPIFY_APP_LISTING_URL");
  });
});
