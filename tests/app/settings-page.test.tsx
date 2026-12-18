import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { cleanup, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { encryptSecret, SECRET_CONTEXT } from "@/lib/crypto/secrets";
import type { Db } from "@/lib/db/client";
import type { FetchLike } from "@/lib/crawl/safe-fetch";
import { aiCredentials, connections, shopifyInstallations, siteSettings, siteWritingProfiles, sites, subscriptions } from "@/lib/db/schema";
import type { OwnedSite } from "@/lib/dashboard/owned-site";
import { createTestDb } from "../helpers/db";
import { fakeShopify, type FakeShopify } from "../helpers/fake-shopify";

const state = vi.hoisted(() => ({
  db: null as unknown,
  fetch: null as unknown,
  user: null as { id: string; email: string; emailVerified: boolean } | null,
  site: null as OwnedSite | null,
}));
vi.mock("@/lib/db/client", () => ({ get db() { return state.db; } }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw new Error(`REDIRECT:${to}`); },
  notFound: () => { throw new Error("NOT_FOUND"); },
}));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: async () => state.user }));
vi.mock("@/lib/dashboard/owned-site", () => ({ getOwnedSite: async () => state.site }));
vi.mock("@/lib/daily/view", () => ({
  buildSiteView: async () => ({
    siteId: state.site!.id, url: state.site!.url, domain: state.site!.domain, dailyEnabled: false, latestReadout: null,
    scoreTrend: [], missedRun: null, gsc: { state: "connect", property: null, googleEmail: null },
  }),
}));
vi.mock("@/lib/crawl/safe-fetch", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/lib/crawl/safe-fetch")>();
  return { ...orig, safeFetch: ((url, init) => (state.fetch as FetchLike)(url, init)) as FetchLike };
});
vi.mock("@/lib/free-audit/enqueue", () => ({ enqueueAuditRunFromWeb: async () => {}, getDailyTokenCap: () => 0 }));
vi.mock("@/lib/gsc/properties", () => ({ listVerifiedProperties: async () => [] }));
vi.mock("@/app/(app)/sites/[siteId]/actions", () => ({ selectGscProperty: async () => {} }));
vi.mock("@/app/(app)/sites/[siteId]/settings/actions", () => ({ connectWp: vi.fn(), startWpConnect: vi.fn(), disconnectWp: vi.fn(), saveAutoTypes: vi.fn(), saveWritingSettings: vi.fn(), saveVoiceStory: vi.fn(), rebuildVoice: vi.fn(), checkShopifyAction: vi.fn(), disconnectShopifyAction: vi.fn(), saveStorefrontPassword: vi.fn(), removeSite: vi.fn() }));

import { LOCKED_COPY } from "@/components/site/locked-tab";
import { SettingsContent } from "@/components/site/settings-content";
import { GatedTab } from "@/components/site/gated-tab";

const PASSWORD = "abcd EFGH 1234 ijkl MNOP 5678";
const API_KEY = "sk-ant-secret-key-0000-9876";
let db: Db;
let secretEnc: string;

const page = async (query: Record<string, string> = {}) =>
  render(await SettingsContent({ params: Promise.resolve({ siteId: state.site!.id }), searchParams: Promise.resolve(query) }));
const headings = () => screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);

beforeEach(async () => {
  vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
  vi.stubEnv("HUI_BETA_EMAILS", "beta@example.com");
  db = await createTestDb();
  state.db = db;
  const [s] = await db.insert(sites).values({ accountId: "acct", url: "https://shop.example/", domain: "shop.example" }).returning();
  state.site = { id: s.id, domain: s.domain, url: s.url, timezone: "UTC", dailyHour: 5, dailyEnabled: false, pausedAt: null };
  state.user = { id: "acct", email: "beta@example.com", emailVerified: true };
  secretEnc = encryptSecret(PASSWORD);
});

async function connect(over: Partial<typeof connections.$inferInsert> = {}) {
  await db.insert(connections).values({
    siteId: state.site!.id, platform: "wordpress", status: "active", wpUrl: "https://shop.example", wpUser: "hui",
    secretEnc, pluginVersion: "1.1.0", seoPlugin: "yoast", capabilities: ["seo_title", "excerpt", "noindex", "llms_txt", "site_tagline"],
    lastCheckedAt: new Date("2026-12-14T09:00:00Z"), ...over,
  });
}

describe("Settings tab", () => {
  it("sections in order: Site, Connection, AI key, Automatic fixes, Search Console, Remove site", async () => {
    await page();
    expect(headings()).toEqual(["Site", "Connection", "AI key", "Automatic fixes", "Writing", "Voice and story", "Remove site"]);
    expect((screen.getByRole("button", { name: "Remove this site" }) as HTMLButtonElement).disabled).toBe(true);
    const sections = screen.getAllByRole("region").map((r) => r.getAttribute("aria-label"));
    expect(sections).toEqual(["Connection", "AI key", "Automatic fixes", "Writing", "Voice and story", "Search Console", "Remove site"]);
    // A site that isn't on Shopify keeps the WordPress wording.
    expect(screen.getByRole("option", { name: "Save as a WordPress draft" })).toBeTruthy();
  });

  it("shows the writing settings with the stored values, the detected language and the voice files", async () => {
    await db.update(sites).set({ interviewsEnabled: false, articlePublishStatus: "publish" }).where(eq(sites.id, state.site!.id));
    await db.insert(siteWritingProfiles).values({ siteId: state.site!.id, voice: "warm and plain", story: "Founded 2019" });
    await page();
    expect((screen.getByRole("switch", { name: /Interview me before each article/ }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByLabelText("When you approve an article") as HTMLSelectElement).value).toBe("publish");
    expect((screen.getByLabelText("Article language") as HTMLInputElement).placeholder).toBe("en");
    expect((screen.getByLabelText("Voice") as HTMLTextAreaElement).value).toBe("warm and plain");
    expect(screen.getByRole("button", { name: "Rebuild from my site" })).toBeTruthy();
  });

  it("an owner-edited voice has no rebuild button, and a full file shows the notice", async () => {
    await db.insert(siteWritingProfiles).values({ siteId: state.site!.id, ownerEditedAt: new Date(), fullSince: new Date() });
    await page();
    expect(screen.queryByRole("button", { name: "Rebuild from my site" })).toBeNull();
    expect(screen.getByText(/is full/)).toBeTruthy();
  });

  it("a manual site: the connect form, no key, no switches", async () => {
    await page();
    expect(screen.getByText("HUI shows each fix for you to copy into your site.")).toBeTruthy();
    expect(screen.getByText("No AI key yet")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Automatic fixes" })).queryAllByRole("switch")).toHaveLength(0);
  });

  it("never renders the WordPress password, its ciphertext or the AI key", async () => {
    await connect();
    await db.insert(aiCredentials).values({
      accountId: "acct", provider: "anthropic", model: "claude-sonnet-4-5", keyEnc: encryptSecret(API_KEY), keyLast4: "9876", validatedAt: new Date(),
    });
    await db.insert(siteSettings).values({ siteId: state.site!.id, autoTypes: ["seo_title"] });
    const { container } = await page({ wp: "connected" });
    expect(screen.getByText("WordPress is connected.")).toBeTruthy();
    expect(screen.getByText("Connected")).toBeTruthy();
    expect(screen.getByText(/9876/)).toBeTruthy();
    expect((screen.getByRole("switch", { name: "SEO title" }) as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByRole("switch", { name: "Search visibility" })).toBeNull();
    const html = container.innerHTML;
    for (const secret of [PASSWORD, secretEnc, API_KEY]) expect(html).not.toContain(secret);
  });

  it("a paused site's notice says switches can still be turned off", async () => {
    await connect();
    await db.insert(siteSettings).values({ siteId: state.site!.id, autoTypes: ["seo_title"] });
    state.site = { ...state.site!, pausedAt: new Date("2026-12-14T09:00:00Z") };
    await page();
    const notice = screen.getByText(/^Paused: over your plan's site limit\. /);
    expect(notice.textContent).toBe(
      "Paused: over your plan's site limit. Automatic fixes and proposals don't run, and you can't connect WordPress or turn automatic fixes on, until your plan allows this site again. You can still turn automatic fixes off or disconnect.",
    );
    expect(screen.getByRole("switch", { name: "SEO title" })).toBeTruthy();
  });

  it("a broken connection gets no switches", async () => {
    await connect({ status: "error", lastError: "WordPress didn't accept that username and application password." });
    await page();
    expect(within(screen.getByRole("region", { name: "Automatic fixes" })).queryAllByRole("switch")).toHaveLength(0);
    expect(screen.getByText("WordPress didn't accept that username and application password.")).toBeTruthy();
  });

  it("a non-beta owner sees the locked copy in place of the new sections", async () => {
    await connect();
    state.user = { id: "acct", email: "me@example.com", emailVerified: true };
    await page({ wp: "connected" });
    expect(screen.getByText(LOCKED_COPY)).toBeTruthy();
    expect(screen.queryByText("WordPress is connected.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Disconnect" })).toBeNull();
    expect(screen.queryByText("No AI key yet")).toBeNull();
  });
});

describe("Settings for a Shopify-connected site", () => {
  const SHOP = "hui-dev-test.myshopify.com";
  const NO_PLAN = "No HUI plan on this store yet. HUI can't change this store until you choose one.";
  let fake: FakeShopify;

  beforeEach(async () => {
    vi.stubEnv("SHOPIFY_APP_HANDLE", "hui-seo");
    fake = fakeShopify();
    vi.stubEnv("SHOPIFY_CLIENT_ID", fake.store.clientId);
    vi.stubEnv("SHOPIFY_CLIENT_SECRET", fake.store.clientSecret);
    state.fetch = fake.fetch;
    // A merchant with no Stripe plan and not on the beta list.
    state.user = { id: "acct", email: "merchant@example.com", emailVerified: true };
    await db.insert(shopifyInstallations).values({
      shopDomain: SHOP, shopGid: "gid://shopify/Shop/1", appId: "fake", status: "active", installedAt: new Date(), shopName: "HUI Dev Test",
      billingStatus: "none", billingCheckedAt: new Date(),
      accessEnc: encryptSecret(fake.store.accessToken, SECRET_CONTEXT.shopifyAccessToken(SHOP)),
      refreshEnc: encryptSecret(fake.store.refreshToken, SECRET_CONTEXT.shopifyRefreshToken(SHOP)),
      tokenExpiresAt: new Date(Date.now() + 30 * 86_400_000),
      refreshExpiresAt: new Date(Date.now() + 80 * 86_400_000),
    });
    await db.insert(connections).values({ siteId: state.site!.id, platform: "shopify", status: "active", shopDomain: SHOP, secretEnc: "", capabilities: ["seo_title"] });
  });

  it("a store without a plan: the card with the choose-a-plan line, and no HUI plan link or price", async () => {
    const { container } = await page();
    expect(screen.getByText(NO_PLAN)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Choose a plan" }).getAttribute("href")).toBe("/dashboard/billing/plan");
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
    expect(screen.queryByText(LOCKED_COPY)).toBeNull();
    for (const a of screen.getAllByRole("link")) expect(a.getAttribute("href")).not.toMatch(/stripe|^\/pricing|^\/dashboard\/billing(?!\/plan$)|admin\.shopify\.com/);
    expect(container.textContent).not.toMatch(/\$\d/);
    // Paid sections stay locked away: no AI key summary, no switches.
    expect(screen.queryByText("No AI key yet")).toBeNull();
    expect(fake.calls).toHaveLength(0);
  });

  it("a saved storefront password shows as saved, and the page holds nothing of it", async () => {
    const storefrontPassword = "open sesame 1";
    const enc = encryptSecret(storefrontPassword, SECRET_CONTEXT.storefrontPassword(state.site!.id));
    await db.insert(siteSettings).values({ siteId: state.site!.id, storefrontPasswordEnc: enc });
    const { container } = await page();
    expect(screen.getByText("Storefront password saved")).toBeTruthy();
    expect(screen.queryByLabelText("Storefront password")).toBeNull();
    expect(container.innerHTML).not.toContain(storefrontPassword);
    expect(container.innerHTML).not.toContain(enc);
  });

  it("opening Settings re-checks a stale plan", async () => {
    await db.update(shopifyInstallations).set({ billingCheckedAt: new Date(Date.now() - 7 * 3600_000) });
    fake.addAppSubscription({ name: "HUI Starter", amount: "49.0" });
    await page();
    expect(fake.billingCalls("HuiAppSubscriptions")).toHaveLength(1);
    expect(screen.getByText("Starter plan, billed through Shopify")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Change plan" }).getAttribute("href")).toBe("/dashboard/billing/plan");
    // Paid through the store's plan: the rest of Settings opens.
    expect(screen.getByText("No AI key yet")).toBeTruthy();
  });

  it("Settings re-checks an unpaid store within a minute", async () => {
    // The store just chose a plan; the last answer ("none") is two minutes old, well inside 6 hours.
    await db.update(shopifyInstallations).set({ billingStatus: "none", billingCheckedAt: new Date(Date.now() - 2 * 60_000) });
    fake.addAppSubscription({ name: "HUI Starter", amount: "49.0" });
    await page();
    expect(fake.billingCalls("HuiAppSubscriptions")).toHaveLength(1);
    expect(screen.getByText("Starter plan, billed through Shopify")).toBeTruthy();
    // A paid store's two-minute-old answer is not asked again.
    cleanup();
    await page();
    expect(fake.billingCalls("HuiAppSubscriptions")).toHaveLength(1);
  });

  it("Remove site on a paid store says the app and its Shopify charge stay", async () => {
    await db.update(shopifyInstallations).set({ billingStatus: "active", billingPlan: "starter", billingCheckedAt: new Date() });
    await page();
    expect(screen.getByRole("heading", { name: "Remove site" })).toBeTruthy();
    expect(screen.getByText(/This doesn.t remove the HUI app from your Shopify store or cancel its Shopify charge\. Cancel the charge on the Billing page before you remove the site, or remove HUI under Apps in your Shopify admin\./)).toBeTruthy();
  });

  it("Remove site on a store with no charge of its own says nothing about a charge", async () => {
    // The account's plan is billed by card; the store has no HUI charge.
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "pro", interval: "month" });
    await page();
    expect(screen.getByText(/This doesn.t remove the HUI app from your Shopify store\. Do that in Shopify admin → Apps\./)).toBeTruthy();
    expect(screen.queryByText(/Shopify charge/)).toBeNull();
  });

  it("another, unpaid site of a Shopify-route account: See plans and Reactivate go to the picker, in Settings and its gated tabs", async () => {
    const [other] = await db.insert(sites).values({ accountId: "acct", url: "https://other.example/", domain: "other.example" }).returning();
    state.site = { ...state.site!, id: other.id, domain: other.domain, url: other.url };
    const gated = async () => render(await GatedTab({ params: Promise.resolve({ siteId: other.id }), slug: "loop", title: "Daily loop" }));
    for (const name of ["See plans", "Reactivate"]) {
      for (const show of [page, gated]) {
        cleanup();
        await show();
        expect(screen.getByRole("link", { name }).getAttribute("href")).toBe("/dashboard/billing/plan");
      }
      await db.insert(subscriptions).values({ id: "sub_old", accountId: "acct", status: "canceled", plan: "pro", interval: "month" }).onConflictDoNothing();
    }
  });

  it("Writing settings on a paid store say a hidden blog post, not a WordPress draft", async () => {
    await db.update(shopifyInstallations).set({ billingStatus: "active", billingPlan: "starter", billingCheckedAt: new Date() });
    await page();
    expect(screen.getByRole("option", { name: "Save as a hidden blog post" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: "Save as a WordPress draft" })).toBeNull();
  });

  it("Settings still renders when the plan re-check fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await db.update(shopifyInstallations).set({ billingStatus: "active", billingPlan: "starter", billingCheckedAt: new Date(Date.now() - 7 * 3600_000) });
    fake.store.graphqlStatuses = [503];
    await page();
    expect(fake.billingCalls("HuiAppSubscriptions")).toHaveLength(1);
    // The stored answer stands: still paid, still the plan line.
    expect(screen.getByText("Starter plan, billed through Shopify")).toBeTruthy();
    expect(screen.getByText("No AI key yet")).toBeTruthy();
    for (const [line] of error.mock.calls) expect(String(line)).not.toContain("shpat_");
    error.mockRestore();
  });

  it("a gated tab on an unpaid store links to HUI's picker, not /pricing", async () => {
    render(await GatedTab({ params: Promise.resolve({ siteId: state.site!.id }), slug: "loop", title: "Daily loop" }));
    expect(screen.getByText(NO_PLAN)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Choose a plan" }).getAttribute("href")).toBe("/dashboard/billing/plan");
    expect(screen.queryByRole("link", { name: "See plans" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Reactivate" })).toBeNull();
  });
});
