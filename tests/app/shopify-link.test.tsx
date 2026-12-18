import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FetchLike } from "@/lib/crawl/safe-fetch";
import { linkShopifyStore, markUninstalled, saveInstallation, STORE_TAKEN_MESSAGE } from "@/lib/connectors/shopify-installation";
import { sealStorePass, SHOPIFY_PASS_COOKIE, type ShopifyTokens } from "@/lib/connectors/shopify-oauth";
import type { Db } from "@/lib/db/client";
import { connections, runs, shopifyInstallations, sites, subscriptions, user } from "@/lib/db/schema";
import { createTestDb } from "../helpers/db";
import { fakeShopify, type FakeShopify } from "../helpers/fake-shopify";

const state = vi.hoisted(() => ({
  db: null as unknown,
  fetch: null as unknown,
  user: null as { id: string; email: string; emailVerified: boolean } | null,
  cookies: new Map<string, string>(),
  set: [] as { name: string; value: string; opts: Record<string, unknown> }[],
  enqueue: null as unknown,
  sync: null as unknown,
  linkFails: false,
}));
vi.mock("@/lib/db/client", () => ({ get db() { return state.db; } }));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: async () => state.user }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({
    get: (name: string) => (state.cookies.has(name) ? { name, value: state.cookies.get(name)! } : undefined),
    set: (name: string, value: string, opts: Record<string, unknown> = {}) => {
      state.set.push({ name, value, opts });
      if (value === "" || opts.maxAge === 0) state.cookies.delete(name);
      else state.cookies.set(name, value);
    },
    delete: (name: string) => {
      state.set.push({ name, value: "", opts: { maxAge: 0 } });
      state.cookies.delete(name);
    },
  }),
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw new Error(`REDIRECT:${to}`); },
  notFound: () => { throw new Error("NOT_FOUND"); },
}));
vi.mock("@/lib/crawl/safe-fetch", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@/lib/crawl/safe-fetch")>();
  return { ...orig, safeFetch: ((url, init) => (state.fetch as FetchLike)(url, init)) as FetchLike };
});
vi.mock("@/lib/free-audit/enqueue", () => ({
  enqueueAuditRunFromWeb: (runId: string) => (state.enqueue as (id: string) => Promise<void>)(runId),
  getDailyTokenCap: () => 10_000_000,
}));

vi.mock("@/lib/billing/stripe", () => ({ getStripe: () => ({}), isBillingConfigured: () => true }));
vi.mock("@/lib/billing/site-limit", async (orig) => ({
  ...(await orig<typeof import("@/lib/billing/site-limit")>()),
  syncAgencyExtraSites: (_db: unknown, accountId: string) => (state.sync as (id: string) => Promise<void>)(accountId),
}));
vi.mock("@/lib/connectors/shopify-installation", async (orig) => {
  const real = await orig<typeof import("@/lib/connectors/shopify-installation")>();
  return { ...real, linkShopifyStore: (...args: Parameters<typeof real.linkShopifyStore>) => (state.linkFails ? Promise.resolve({ ok: false as const, error: "Not linked." }) : real.linkShopifyStore(...args)) };
});

import { linkShopifyStoreAction } from "@/app/(app)/shopify/link/actions";
import { ShopifyLinkContent } from "@/components/site/shopify-link-content";

const SHOP = "hui-dev-test.myshopify.com";
let db: Db;
let shop: FakeShopify;
let installedAt: Date;
/** The account's site on the store's primary domain. */
let siteId: string;

const NO_PASS = "Open HUI from Apps in your Shopify admin to connect your store.";
const choosePlan = (id: string) => ({ choosePlan: { siteId: id, reason: "no_plan" } });
const movePlan = (id: string, plan: string, interval: string) => ({ choosePlan: { siteId: id, reason: "move_from_stripe", plan, interval } });
const givePlan = () => db.update(shopifyInstallations).set({ billingStatus: "active", billingPlan: "starter", billingCheckedAt: new Date() });

async function install(now = new Date()): Promise<Date> {
  const tokens: ShopifyTokens = {
    accessToken: shop.store.accessToken,
    refreshToken: shop.store.refreshToken,
    scope: shop.store.scope,
    scopes: shop.store.scope.split(","),
    accessExpiresAt: new Date(now.getTime() + 3600_000),
    refreshExpiresAt: new Date(now.getTime() + 90 * 86400_000),
  };
  const r = await saveInstallation(db, { shop: SHOP, tokens, appId: shop.store.clientId }, shop.fetch, now);
  if (!r.ok) throw new Error(r.error);
  return r.installedAt;
}
async function addSite(accountId: string, domain: string): Promise<string> {
  const [s] = await db.insert(sites).values({ accountId, url: `https://${domain}/`, domain }).returning();
  return s.id;
}
const givePass = (p: { shop?: string; installedAt?: number } = {}) =>
  state.cookies.set(SHOPIFY_PASS_COOKIE, sealStorePass({ shop: p.shop ?? SHOP, installedAt: p.installedAt ?? installedAt.getTime() }));
const content = async (query: Record<string, string> = {}) =>
  render(await ShopifyLinkContent({ searchParams: Promise.resolve(query) }));
const submit = (fields: Record<string, string>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return linkShopifyStoreAction({}, fd);
};
const connectionOf = async (id: string) => (await db.select().from(connections).where(eq(connections.siteId, id)))[0];
const passCleared = () =>
  state.set.some((c) => c.name === SHOPIFY_PASS_COOKIE && c.value === "" && c.opts.maxAge === 0) && !state.cookies.has(SHOPIFY_PASS_COOKIE);

beforeEach(async () => {
  vi.unstubAllEnvs();
  vi.stubEnv("HUI_MASTER_KEY", randomBytes(32).toString("base64"));
  vi.stubEnv("HUI_BETA_EMAILS", "beta@example.com");
  db = await createTestDb();
  state.db = db;
  shop = fakeShopify();
  // A public domain: "Add a site" refuses reserved names such as .example.
  shop.store.shopInfo.primaryHost = "hui-dev-test.com";
  state.fetch = shop.fetch;
  vi.stubEnv("SHOPIFY_CLIENT_ID", shop.store.clientId);
  vi.stubEnv("SHOPIFY_CLIENT_SECRET", shop.store.clientSecret);
  vi.stubEnv("SHOPIFY_APP_HANDLE", "hui-seo");
  state.cookies.clear();
  state.set = [];
  state.enqueue = vi.fn(async () => {});
  state.sync = vi.fn(async () => {});
  state.linkFails = false;
  // Not on the beta list and no Stripe plan: a merchant who came from Shopify.
  state.user = { id: "acct", email: "merchant@example.com", emailVerified: true };
  await db.insert(user).values({ id: "acct", name: "Merchant", email: "merchant@example.com", emailVerified: true });
  installedAt = await install();
  siteId = await addSite("acct", "hui-dev-test.com");
});

describe("/shopify/link page", () => {
  it("a signed-out visitor is sent to sign-in and comes back", async () => {
    state.user = null;
    givePass();
    await expect(content()).rejects.toThrow(`REDIRECT:/sign-in?next=${encodeURIComponent("/shopify/link")}`);
  });

  it("shows fixed copy for a problem flag, never text from the URL", async () => {
    await content({ problem: "expired" });
    expect(screen.getByText("That took too long. Open HUI from Apps in your Shopify admin to try again.")).toBeTruthy();
    document.body.innerHTML = "";
    await content({ problem: "failed" });
    expect(screen.getByText("Shopify didn't finish connecting HUI. Open HUI from Apps in your Shopify admin to try again.")).toBeTruthy();
    document.body.innerHTML = "";
    givePass();
    await content({ problem: "<b>pwned</b>" });
    expect(document.body.textContent).not.toContain("pwned");
  });

  it("without a store pass, says where to start and shows nothing about any store", async () => {
    await content();
    expect(screen.getByText(NO_PASS)).toBeTruthy();
    expect(document.body.textContent).not.toContain(SHOP);
    expect(screen.queryByRole("button", { name: "Connect this store" })).toBeNull();
  });

  it("a pass older than the current installation shows nothing about the store", async () => {
    givePass({ installedAt: installedAt.getTime() - 1000 });
    await content();
    expect(screen.getByText(NO_PASS)).toBeTruthy();
    expect(document.body.textContent).not.toContain(SHOP);
  });

  it("offers the matching site and the store's name and address", async () => {
    givePass();
    await content();
    expect(screen.getByText("HUI Dev Test")).toBeTruthy();
    expect(screen.getByText(SHOP)).toBeTruthy();
    const radio = screen.getByRole("radio", { name: "hui-dev-test.com" }) as HTMLInputElement;
    expect(radio.value).toBe(siteId);
    expect(screen.queryByText(/^Add .* to HUI$/)).toBeNull();
    expect(screen.getByRole("button", { name: "Connect this store" })).toBeTruthy();
  });

  it("offers to add the store's domain when no site matches", async () => {
    await db.delete(sites).where(eq(sites.id, siteId));
    givePass();
    await content();
    const radio = screen.getByRole("radio", { name: "Add hui-dev-test.com to HUI" }) as HTMLInputElement;
    expect(radio.value).toBe("new");
  });

  it("a store already linked to this account goes to that site's Settings", async () => {
    expect(await linkShopifyStore(db, { accountId: "acct", siteId, shop: SHOP })).toEqual({ ok: true });
    givePass();
    // Through the route that clears the store pass (a page can't set cookies), then to Settings.
    await expect(content()).rejects.toThrow(`REDIRECT:/api/shopify/link-done?site=${siteId}`);
  });

  it("a store taken by another account shows the taken message and no form", async () => {
    const theirs = await addSite("someone-else", "hui-dev-test.com");
    expect(await linkShopifyStore(db, { accountId: "someone-else", siteId: theirs, shop: SHOP })).toEqual({ ok: true });
    givePass();
    await content();
    expect(screen.getByText(STORE_TAKEN_MESSAGE)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connect this store" })).toBeNull();
    expect(screen.queryByRole("radio")).toBeNull();
  });

  it("?plan=checked forwards to the account's Shopify-connected site", async () => {
    expect(await linkShopifyStore(db, { accountId: "acct", siteId, shop: SHOP })).toEqual({ ok: true });
    // No store pass: the welcome link from Shopify's plan page.
    await expect(content({ plan: "checked" })).rejects.toThrow(`REDIRECT:/sites/${siteId}/settings`);
  });

  it("?plan=checked goes to the dashboard without exactly one Shopify-connected site", async () => {
    await expect(content({ plan: "checked" })).rejects.toThrow("REDIRECT:/dashboard");
    // Someone else's store being linked changes nothing for this account.
    const theirs = await addSite("someone-else", "hui-dev-test.com");
    expect(await linkShopifyStore(db, { accountId: "someone-else", siteId: theirs, shop: SHOP })).toEqual({ ok: true });
    await expect(content({ plan: "checked" })).rejects.toThrow("REDIRECT:/dashboard");
  });

  it("?plan=checked signed out goes to sign-in and comes back to the check", async () => {
    state.user = null;
    await expect(content({ plan: "checked" })).rejects.toThrow(`REDIRECT:/sign-in?next=${encodeURIComponent("/shopify/link?plan=checked")}`);
  });

  it("after linking, a store without a plan sees the choose-a-plan step", async () => {
    givePass();
    await content();
    fireEvent.click(screen.getByRole("button", { name: "Connect this store" }));
    expect(await screen.findByText("Last step: choose your HUI plan. Shopify adds it to your Shopify bill.")).toBeTruthy();
    const link = screen.getByRole("link", { name: "Choose a plan" });
    expect(link.getAttribute("href")).toBe("/dashboard/billing/plan");
    expect(link.getAttribute("target")).toBeNull();
    expect((await connectionOf(siteId)).status).toBe("active");
    // No price, no Stripe link.
    expect(document.body.textContent).not.toMatch(/\$\d/);
    expect(screen.queryByRole("link", { name: /see plans|pricing/i })).toBeNull();
  });

  it("after linking, a card-billed account sees Move your plan to Shopify linking to the picker with its tier preselected", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "pro", interval: "year" });
    givePass();
    await content();
    fireEvent.click(screen.getByRole("button", { name: "Connect this store" }));
    expect(
      await screen.findByText("Your Pro plan is billed by card. To apply fixes to this store, move your plan to Shopify. Your card plan then ends at the end of its period."),
    ).toBeTruthy();
    expect(screen.getByRole("link", { name: "Move your plan to Shopify" }).getAttribute("href")).toBe("/dashboard/billing/plan?move=1&plan=pro&interval=year");
    expect(screen.queryByText(/Last step/)).toBeNull();
    expect(screen.queryByRole("link", { name: "Choose a plan" })).toBeNull();
  });
});

describe("linkShopifyStoreAction", () => {
  it("linking without a store pass is refused", async () => {
    expect(await submit({ siteId })).toEqual({ error: NO_PASS });
    expect(await connectionOf(siteId)).toBeUndefined();
  });

  it("an expired or forged pass is refused", async () => {
    state.cookies.set(SHOPIFY_PASS_COOKIE, sealStorePass({ shop: SHOP, installedAt: installedAt.getTime() }, Date.now() - 2 * 3600_000));
    expect(await submit({ siteId })).toEqual({ error: NO_PASS });
    state.cookies.set(SHOPIFY_PASS_COOKIE, "garbage");
    expect(await submit({ siteId })).toEqual({ error: NO_PASS });
    expect(await connectionOf(siteId)).toBeUndefined();
  });

  it("a pass older than the current installation is refused", async () => {
    givePass();
    // The store was removed and installed again since this pass was issued.
    await markUninstalled(db, SHOP, new Date(Date.now() + 1000));
    await install(new Date(Date.now() + 2000));
    expect(await submit({ siteId })).toEqual({ error: NO_PASS });
    expect(await connectionOf(siteId)).toBeUndefined();
  });

  it("the shop comes from the pass, not from the form", async () => {
    // A pass for a store that isn't installed; the form names the installed one.
    givePass({ shop: "another-store.myshopify.com" });
    expect(await submit({ siteId, shop: SHOP })).toEqual({ error: NO_PASS });
    expect(await connectionOf(siteId)).toBeUndefined();
    // With a valid pass, a forged shop field changes nothing about which store is linked.
    givePass();
    expect(await submit({ siteId, shop: "evil.myshopify.com" })).toEqual(choosePlan(siteId));
    expect((await connectionOf(siteId)).shopDomain).toBe(SHOP);
  });

  it("a site id that isn't one of the offered sites is refused", async () => {
    givePass();
    const other = await addSite("acct", "other.example");
    const theirs = await addSite("someone-else", "hui-dev-test.com");
    for (const id of [other, theirs, "not-a-uuid", ""]) {
      expect(await submit({ siteId: id })).toEqual({ error: "Choose the site for this store." });
    }
    expect(await submit({})).toEqual({ error: "Choose the site for this store." });
    // "new" is only offered when no site matches.
    expect(await submit({ siteId: "new" })).toEqual({ error: "Choose the site for this store." });
    expect(await db.select().from(connections)).toHaveLength(0);
    expect(await db.select().from(sites)).toHaveLength(3);
  });

  it("links the matching site and clears the pass", async () => {
    givePass();
    expect(await submit({ siteId })).toEqual(choosePlan(siteId));
    const row = await connectionOf(siteId);
    expect(row).toMatchObject({ platform: "shopify", status: "active", shopDomain: SHOP });
    expect(passCleared()).toBe(true);
    const cleared = state.set.find((c) => c.name === SHOPIFY_PASS_COOKIE)!;
    expect(cleared.opts).toMatchObject({ path: "/", httpOnly: true, sameSite: "lax" });
  });

  it("relinks a site whose link was cut by an uninstall, with a fresh pass", async () => {
    expect(await linkShopifyStore(db, { accountId: "acct", siteId, shop: SHOP })).toEqual({ ok: true });
    await markUninstalled(db, SHOP, new Date(Date.now() + 1000));
    installedAt = await install(new Date(Date.now() + 2000));
    expect((await connectionOf(siteId)).status).toBe("disconnected");
    await givePlan();
    givePass();
    await expect(submit({ siteId })).rejects.toThrow(`REDIRECT:/sites/${siteId}/settings?shopify=connected`);
    expect((await connectionOf(siteId)).status).toBe("active");
  });

  it('"new" adds the store\'s domain as a site and links it', async () => {
    await db.delete(sites).where(eq(sites.id, siteId));
    givePass();
    const result = await submit({ siteId: "new" });
    const [site] = await db.select().from(sites).where(eq(sites.accountId, "acct"));
    expect(site.domain).toBe("hui-dev-test.com");
    expect(result).toEqual(choosePlan(site.id));
    expect(await connectionOf(site.id)).toMatchObject({ platform: "shopify", status: "active", shopDomain: SHOP });
    expect(passCleared()).toBe(true);
  });

  it('"new" works for an account with no Stripe plan, and starts no audit on HUI\'s key', async () => {
    await db.delete(sites).where(eq(sites.id, siteId));
    expect(await db.select().from(subscriptions)).toHaveLength(0);
    givePass();
    expect(await submit({ siteId: "new" })).toMatchObject({ choosePlan: { reason: "no_plan" } });
    expect(await db.select().from(sites)).toHaveLength(1);
    expect(await db.select().from(runs)).toHaveLength(0);
    expect(state.enqueue).not.toHaveBeenCalled();
  });

  it("a store with a plan goes straight to the site", async () => {
    await givePlan();
    givePass();
    await expect(submit({ siteId })).rejects.toThrow(`REDIRECT:/sites/${siteId}/settings?shopify=connected`);
    expect(passCleared()).toBe(true);
  });

  it("a second store on a paying account goes straight to Settings", async () => {
    // Another of the account's sites is linked to a store that already bills the account's plan.
    const OTHER = "hui-other.myshopify.com";
    const first = await addSite("acct", "hui-other.example");
    await db.insert(shopifyInstallations).values({
      shopDomain: OTHER, appId: "app", status: "active", installedAt: new Date("2026-01-01T00:00:00Z"),
      accessEnc: "", refreshEnc: "", billingStatus: "active", billingPlan: "pro", billingInterval: "month", billingCheckedAt: new Date(),
    });
    await db.insert(connections).values({ siteId: first, platform: "shopify", status: "active", shopDomain: OTHER, secretEnc: "", capabilities: [] });
    givePass();
    await expect(submit({ siteId })).rejects.toThrow(`REDIRECT:/sites/${siteId}/settings?shopify=connected`);
    expect((await connectionOf(siteId)).status).toBe("active");
    expect(passCleared()).toBe(true);
  });

  it("linking a store that already has a plan starts the site's first audit at once", async () => {
    await givePlan();
    givePass();
    await expect(submit({ siteId })).rejects.toThrow(/REDIRECT:/);
    const all = await db.select().from(runs).where(eq(runs.siteId, siteId));
    expect(all).toHaveLength(1);
    expect(state.enqueue).toHaveBeenCalledWith(all[0].id);
  });

  it("an account paying by card is asked to move its plan to Shopify", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "pro", interval: "month" });
    givePass();
    expect(await submit({ siteId })).toEqual(movePlan(siteId, "pro", "month"));
    expect((await connectionOf(siteId)).status).toBe("active");
  });

  it('"new" over the account\'s site limit adds the store\'s site paused', async () => {
    await db.delete(sites).where(eq(sites.id, siteId));
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "starter", interval: "month" });
    const older = await addSite("acct", "older.example");
    await db.update(sites).set({ createdAt: new Date("2026-01-01T00:00:00Z") }).where(eq(sites.id, older));
    givePass();
    const result = await submit({ siteId: "new" });
    const [store] = await db.select().from(sites).where(eq(sites.domain, "hui-dev-test.com"));
    expect(result).toEqual(movePlan(store.id, "starter", "month"));
    expect(store.pausedAt).not.toBeNull();
    expect((await db.select().from(sites).where(eq(sites.id, older)))[0].pausedAt).toBeNull();
    // Paused: no first audit for it.
    expect(await db.select().from(runs).where(eq(runs.siteId, store.id))).toHaveLength(0);
  });

  describe("a card-billed Agency account past its included sites", () => {
    beforeEach(async () => {
      await db.delete(sites).where(eq(sites.id, siteId));
      await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "agency", interval: "month" });
      for (let i = 0; i < 10; i++) await addSite("acct", `s${i}.example`);
    });

    it("is asked to confirm the extra site: nothing is added and the store pass stays", async () => {
      givePass();
      expect(await submit({ siteId: "new" })).toEqual({ confirmExtraSite: true });
      expect(await db.select().from(sites)).toHaveLength(10);
      expect(state.sync).not.toHaveBeenCalled();
      expect(passCleared()).toBe(false);
      expect(state.cookies.has(SHOPIFY_PASS_COOKIE)).toBe(true);
    });

    it("confirmed: the site is added, linked and billed as an extra site", async () => {
      givePass();
      const result = await submit({ siteId: "new", confirmExtraSite: "1" });
      const [store] = await db.select().from(sites).where(eq(sites.domain, "hui-dev-test.com"));
      expect(result).toEqual(movePlan(store.id, "agency", "month"));
      expect(state.sync).toHaveBeenCalledWith("acct");
      expect(passCleared()).toBe(true);
    });

    it("the form shows the add-a-site price and posts the confirmation", async () => {
      givePass();
      await content();
      fireEvent.click(screen.getByRole("button", { name: "Connect this store" }));
      expect(await screen.findByText("Adding this site costs $19/mo ($190/yr on annual), prorated. Add it?")).toBeTruthy();
      expect(screen.getByText("hui-dev-test.com", { exact: false })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Add it and connect" }));
      expect(await screen.findByRole("link", { name: "Move your plan to Shopify" })).toBeTruthy();
      expect(await db.select().from(sites)).toHaveLength(11);
    });
  });

  it("a link that fails after the site was added still applies the site limit", async () => {
    await db.delete(sites).where(eq(sites.id, siteId));
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "starter", interval: "month" });
    const older = await addSite("acct", "older.example");
    await db.update(sites).set({ createdAt: new Date("2026-01-01T00:00:00Z") }).where(eq(sites.id, older));
    state.linkFails = true;
    givePass();
    expect(await submit({ siteId: "new" })).toEqual({ error: "Not linked." });
    const [added] = await db.select().from(sites).where(eq(sites.domain, "hui-dev-test.com"));
    expect(added.pausedAt).not.toBeNull();
    expect(passCleared()).toBe(false);
  });

  it("a store taken by another account is refused", async () => {
    const theirs = await addSite("someone-else", "hui-dev-test.com");
    expect(await linkShopifyStore(db, { accountId: "someone-else", siteId: theirs, shop: SHOP })).toEqual({ ok: true });
    givePass();
    expect(await submit({ siteId })).toEqual({ error: STORE_TAKEN_MESSAGE });
    expect(await connectionOf(siteId)).toBeUndefined();
  });

  it("signed out: to sign-in, nothing linked", async () => {
    state.user = null;
    givePass();
    await expect(submit({ siteId })).rejects.toThrow(`REDIRECT:/sign-in?next=${encodeURIComponent("/shopify/link")}`);
    expect(await connectionOf(siteId)).toBeUndefined();
  });
});
