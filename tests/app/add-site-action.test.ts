import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { connections, runs, shopifyInstallations, sites, subscriptions } from "@/lib/db/schema";
import { createTestDb } from "../helpers/db";
import { fakeStripeSubscription } from "../helpers/fake-stripe";

const state = vi.hoisted(() => ({ db: null as unknown, user: null as { id: string; email: string; emailVerified: boolean } | null }));
const trigger = vi.hoisted(() => vi.fn());
const stripeState = vi.hoisted(() => ({ stripe: null as unknown }));
vi.mock("@/lib/billing/stripe", () => ({ getStripe: () => stripeState.stripe }));
vi.mock("@/lib/db/client", () => ({ get db() { return state.db; } }));
vi.mock("next/headers", () => ({ headers: async () => new Headers(), cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: async () => state.user }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw new Error(`REDIRECT:${to}`); },
}));
vi.mock("@/lib/free-audit/enqueue", () => ({
  getDailyTokenCap: () => 10_000_000,
  enqueueAuditRunFromWeb: async (id: string) => { trigger(id); },
}));

import { addSite as add } from "@/app/(app)/dashboard/actions";

let db: Db;
const form = (url: string) => { const f = new FormData(); f.set("url", url); return f; };
const addSite = (f: FormData) => add({}, f);

beforeEach(async () => {
  process.env.HUI_BETA_EMAILS = "beta@example.com";
  trigger.mockReset();
  db = await createTestDb();
  state.db = db;
  state.user = { id: "acct", email: "beta@example.com", emailVerified: true };
});

describe("addSite action", () => {
  it("redirects a started add to the audit inside the new site's workspace", async () => {
    await expect(addSite(form("example.com"))).rejects.toThrow(/^REDIRECT:\/sites\/[0-9a-f-]{36}\/audits\/[0-9a-f-]{36}$/);
    const [run] = await db.select().from(runs);
    const [site] = await db.select().from(sites);
    expect(run!.siteId).toBe(site!.id);
    expect(run!.mode).toBe("beta");
    expect(trigger).toHaveBeenCalledWith(run!.id);
  });

  it("signed out goes to sign-in and creates nothing", async () => {
    state.user = null;
    await expect(addSite(form("example.com"))).rejects.toThrow("REDIRECT:/sign-in");
    expect(await db.select().from(sites)).toHaveLength(0);
  });

  it("denials come back as state, with the existing site for already_added", async () => {
    state.user = { id: "acct", email: "other@example.com", emailVerified: true };
    expect(await addSite(form("example.com"))).toEqual({ notice: { reason: "no_plan", destination: { route: "stripe", href: "/pricing" } } });
    state.user = { id: "acct", email: "beta@example.com", emailVerified: true };
    expect(await addSite(form("http://localhost"))).toEqual({ notice: { reason: "invalid_url" } });
    await expect(addSite(form("example.com"))).rejects.toThrow(/REDIRECT:\/sites\//);
    const [site] = await db.select().from(sites);
    expect(await addSite(form("www.example.com"))).toEqual({ notice: { reason: "already_added", siteId: site!.id } });
  });

  it("a missing url field is invalid_url", async () => {
    expect(await addSite(new FormData())).toEqual({ notice: { reason: "invalid_url" } });
  });

  it("site_limit carries the plan's limit", async () => {
    state.user = { id: "acct", email: "payer@example.com", emailVerified: true };
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "starter", interval: "month" });
    await db.insert(sites).values({ accountId: "acct", url: "https://a.com", domain: "a.com" });
    expect(await addSite(form("b.com"))).toEqual({ notice: { reason: "site_limit", limit: 1, billedBy: "stripe", destination: { route: "stripe", href: "/pricing" } } });
  });

  it("a Shopify-route account's refusals carry the picker", async () => {
    state.user = { id: "acct", email: "merchant@example.com", emailVerified: true };
    const [s] = await db.insert(sites).values({ accountId: "acct", url: "https://a.com", domain: "a.com" }).returning();
    await db.insert(shopifyInstallations).values({ shopDomain: "a.myshopify.com", appId: "app", status: "active", installedAt: new Date() });
    await db.insert(connections).values({ siteId: s!.id, platform: "shopify", status: "active", shopDomain: "a.myshopify.com", secretEnc: "", capabilities: [] });
    const destination = { route: "shopify", href: "/dashboard/billing/plan" };
    expect(await addSite(form("b.com"))).toEqual({ notice: { reason: "no_plan", destination } });
    await db.update(shopifyInstallations).set({ billingStatus: "active", billingPlan: "starter", billingInterval: "month" });
    expect(await addSite(form("b.com"))).toEqual({ notice: { reason: "site_limit", limit: 1, billedBy: "shopify", destination } });
    await db.update(shopifyInstallations).set({ billingPlan: "agency", billingTest: true });
    expect(await addSite(form("b.com"))).toEqual({ notice: { reason: "site_limit", limit: 1, billedBy: "shopify", testCharge: true, destination } });
  });

  it("Agency at 10 asks to confirm (echoing the url), then a confirmed submit adds the site and bills 1 extra", async () => {
    state.user = { id: "acct", email: "payer@example.com", emailVerified: true };
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "agency", interval: "month" });
    await db.insert(sites).values(Array.from({ length: 10 }, (_, i) => ({ accountId: "acct", url: `https://s${i}.com`, domain: `s${i}.com` })));
    const f = fakeStripeSubscription("sub_1", "hui_agency_monthly");
    stripeState.stripe = f.stripe;
    expect(await addSite(form("https://new.com/a?b=1"))).toEqual({ notice: { reason: "confirm_extra_site", url: "https://new.com/a?b=1" } });
    expect(await db.select().from(sites)).toHaveLength(10);
    const confirmed = form("eleven.com");
    confirmed.set("confirmExtraSite", "1");
    await expect(addSite(confirmed)).rejects.toThrow(/^REDIRECT:\/sites\/[0-9a-f-]{36}\/audits\//);
    expect(await db.select().from(sites)).toHaveLength(11);
    expect(f.extraSites()).toBe(1);
  });
});
