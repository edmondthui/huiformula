import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOUSE_KEY_COPY } from "@/components/app/house-key-notice";
import type { Db } from "@/lib/db/client";
import { connections, shopifyInstallations, sites, subscriptions, user } from "@/lib/db/schema";
import { createTestDb } from "../helpers/db";

const state = vi.hoisted(() => ({ db: null as unknown, user: null as { id: string; email: string; emailVerified: boolean } | null }));
class Redirect extends Error { constructor(readonly to: string) { super(to); } }
vi.mock("@/lib/db/client", () => ({ get db() { return state.db; } }));
vi.mock("next/headers", () => ({ headers: async () => new Headers(), cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: async () => state.user }));
vi.mock("next/navigation", () => ({ redirect: (to: string) => { throw new Redirect(to); }, useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/app/(app)/account/ai/actions", () => ({ saveAiKey: async () => ({}), removeAiKey: async () => {}, testAiKey: async () => ({ ok: true }) }));

import { AiPageContent } from "@/components/account/ai-page-content";

const SHOP = "hui-dev-test.myshopify.com";
let db: Db;

beforeEach(async () => {
  db = await createTestDb();
  state.db = db;
  state.user = { id: "acct", email: "merchant@example.com", emailVerified: true };
  vi.stubEnv("HUI_BETA_EMAILS", "");
  vi.stubEnv("HUI_FREE_PROVIDER", "google");
  vi.stubEnv("HUI_FREE_MODEL", "gemini-free");
  vi.stubEnv("HUI_FREE_API_KEY", "AIza-house-key");
  vi.stubEnv("HUI_HOUSE_MONTHLY_TOKEN_CAP", "250000");
  await db.insert(user).values({ id: "acct", name: "Merchant", email: "merchant@example.com", emailVerified: true });
});
afterEach(() => vi.unstubAllEnvs());

/** A site of the account linked to a store whose HUI plan in Shopify is `billing`. */
async function linkStore(billing: "active" | "none") {
  const [site] = await db.insert(sites).values({ accountId: "acct", url: "https://hui-dev-test.example/", domain: "hui-dev-test.example" }).returning();
  await db.insert(shopifyInstallations).values({ shopDomain: SHOP, appId: "app", status: "active", installedAt: new Date(), accessEnc: "x", billingStatus: billing });
  await db.insert(connections).values({ siteId: site.id, platform: "shopify", status: "active", shopDomain: SHOP, secretEnc: "", capabilities: [] });
}

const page = async () => render(await AiPageContent({ searchParams: Promise.resolve({}) }));

describe("/account/ai: HUI's free key", () => {
  it("an account paid only through Shopify, with no key of its own, is told its work runs on HUI's free model, with HUI's monthly limit", async () => {
    await linkStore("active");
    const { container } = await page();
    expect(screen.getByText(HOUSE_KEY_COPY)).toBeTruthy();
    expect(screen.getByText("0 of 250,000 free tokens used this month.")).toBeTruthy();
    expect(container.innerHTML).not.toContain("AIza-house-key");
  });

  it("a Stripe-paying account sees the same notice and limit", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "pro", interval: "month" });
    await page();
    expect(screen.getByText(HOUSE_KEY_COPY)).toBeTruthy();
    expect(screen.getByText("0 of 250,000 free tokens used this month.")).toBeTruthy();
  });

  it("a store without a plan gets neither the key page nor HUI's key", async () => {
    await linkStore("none");
    await page();
    expect(screen.queryByText(HOUSE_KEY_COPY)).toBeNull();
    expect(screen.queryByText(/free tokens used this month/)).toBeNull();
    expect(screen.getByRole("link", { name: "See plans" }).getAttribute("href")).toBe("/dashboard/billing/plan");
  });
});
