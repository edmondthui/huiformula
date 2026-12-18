import { render, screen } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DashboardContent } from "@/components/dashboard/dashboard-content";
import type { Db } from "@/lib/db/client";
import type { SiteCard } from "@/lib/dashboard/sites";
import { connections, shopifyInstallations, sites, subscriptions } from "@/lib/db/schema";
import { createTestDb } from "../helpers/db";

const state = vi.hoisted(() => ({ db: null as unknown }));
const getSessionUser = vi.fn();
const listSiteCards = vi.fn<() => Promise<SiteCard[]>>();
class Redirect extends Error { constructor(readonly to: string) { super(to); } }
vi.mock("next/headers", () => ({ headers: async () => new Headers(), cookies: async () => ({ get: () => undefined }) }));
vi.mock("next/navigation", () => ({ redirect: (to: string) => { throw new Redirect(to); }, usePathname: () => "/dashboard" }));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: (h: Headers) => getSessionUser(h) }));
vi.mock("@/lib/db/client", () => ({ get db() { return state.db; } }));
vi.mock("@/app/(app)/dashboard/actions", () => ({ addSite: async () => {} }));
vi.mock("@/lib/dashboard/sites", () => ({ listSiteCards: () => listSiteCards() }));

const site: SiteCard = {
  siteId: "s1", domain: "example.com", score: null, scoreReason: null,
  daily: { enabled: false, lastRunStatus: null, lastRunAt: null, missed: false },
  gscConnected: false, paused: false, toReview: 0, articlesWaiting: 0,
};

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
  state.db = db;
}, 60_000);

beforeEach(async () => {
  await db.delete(subscriptions);
  getSessionUser.mockReset();
  listSiteCards.mockReset();
  vi.stubEnv("HUI_BETA_EMAILS", "beta@example.com");
});

describe("DashboardContent", () => {
  it("redirects signed-out visitors to sign-in with next=/dashboard", async () => {
    getSessionUser.mockResolvedValue(null);
    await expect(DashboardContent()).rejects.toMatchObject({ to: "/sign-in?next=%2Fdashboard" });
    expect(listSiteCards).not.toHaveBeenCalled();
  });

  it("shows the empty state with the free-audit link to an account without paid access", async () => {
    getSessionUser.mockResolvedValue({ id: "u1", email: "me@example.com", emailVerified: true });
    listSiteCards.mockResolvedValue([]);
    render(await DashboardContent());
    expect(screen.getByText("Add your first site")).toBeTruthy();
    expect(screen.getByRole("link", { name: /free audit/i }).getAttribute("href")).toBe("/#audit");
  });

  it("shows no free-audit link to a beta user with no sites", async () => {
    getSessionUser.mockResolvedValue({ id: "u2", email: "Beta@Example.com", emailVerified: true });
    listSiteCards.mockResolvedValue([]);
    render(await DashboardContent());
    expect(screen.getByText("Add your first site")).toBeTruthy();
    expect(screen.queryByRole("link", { name: /free audit/i })).toBeNull();
  });

  it("an active Starter subscriber (not beta) gets the add-site form; a canceled one gets Reactivate and no form", async () => {
    getSessionUser.mockResolvedValue({ id: "u1", email: "me@example.com", emailVerified: true });
    listSiteCards.mockResolvedValue([site]);
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "u1", status: "active", plan: "starter", interval: "month" });
    const a = render(await DashboardContent());
    expect(screen.getByRole("button", { name: "Add a site" })).toBeTruthy();
    expect(screen.queryByText(/Your plan is inactive/)).toBeNull();
    a.unmount();
    await db.update(subscriptions).set({ status: "canceled" });
    render(await DashboardContent());
    expect(screen.queryByRole("button", { name: "Add a site" })).toBeNull();
    expect(screen.getByText(/Your plan is inactive\. Your data is kept\./)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Reactivate" }).getAttribute("href")).toBe("/dashboard/billing");
  });

  it("a Shopify-route account's Reactivate goes to the picker", async () => {
    getSessionUser.mockResolvedValue({ id: "u9", email: "merchant@example.com", emailVerified: true });
    listSiteCards.mockResolvedValue([site]);
    await db.insert(subscriptions).values({ id: "sub_9", accountId: "u9", status: "canceled", plan: "starter", interval: "month" });
    const [s] = await db.insert(sites).values({ accountId: "u9", url: "https://store.example/", domain: "store.example" }).returning();
    await db.insert(shopifyInstallations).values({ shopDomain: "dash.myshopify.com", appId: "app", status: "active", installedAt: new Date() });
    await db.insert(connections).values({ siteId: s!.id, platform: "shopify", status: "active", shopDomain: "dash.myshopify.com", secretEnc: "", capabilities: [] });
    render(await DashboardContent());
    expect(screen.getByRole("link", { name: "Reactivate" }).getAttribute("href")).toBe("/dashboard/billing/plan");
  });

  it("lists a card per site, linking to the site page", async () => {
    getSessionUser.mockResolvedValue({ id: "u1", email: "me@example.com", emailVerified: true });
    listSiteCards.mockResolvedValue([site, { ...site, siteId: "s2", domain: "other.com" }]);
    render(await DashboardContent());
    expect(screen.getByRole("link", { name: "example.com" }).getAttribute("href")).toBe("/sites/s1");
    expect(screen.getByRole("link", { name: "other.com" }).getAttribute("href")).toBe("/sites/s2");
  });

  it("accounts with paid access get the add-site form (empty state and above the list); others do not", async () => {
    getSessionUser.mockResolvedValue({ id: "u2", email: "beta@example.com", emailVerified: true });
    listSiteCards.mockResolvedValue([]);
    const first = render(await DashboardContent());
    expect(screen.getByLabelText("Add a site")).toBeTruthy();
    first.unmount();
    listSiteCards.mockResolvedValue([site]);
    const second = render(await DashboardContent());
    expect(screen.getByRole("button", { name: "Add a site" })).toBeTruthy();
    second.unmount();
    getSessionUser.mockResolvedValue({ id: "u1", email: "me@example.com", emailVerified: true });
    render(await DashboardContent());
    expect(screen.queryByRole("button", { name: "Add a site" })).toBeNull();
  });

  it("a paused site card says why", async () => {
    getSessionUser.mockResolvedValue({ id: "u1", email: "me@example.com", emailVerified: true });
    listSiteCards.mockResolvedValue([{ ...site, paused: true }, { ...site, siteId: "s2", domain: "other.com" }]);
    render(await DashboardContent());
    expect(screen.getAllByText("Paused: over your plan's site limit")).toHaveLength(1);
  });

  it("links Your AI key for owners with paid access only", async () => {
    getSessionUser.mockResolvedValue({ id: "u2", email: "beta@example.com", emailVerified: true });
    listSiteCards.mockResolvedValue([site]);
    const a = render(await DashboardContent());
    expect(screen.getByRole("link", { name: "Your AI key" }).getAttribute("href")).toBe("/account/ai");
    a.unmount();
    getSessionUser.mockResolvedValue({ id: "u1", email: "me@example.com", emailVerified: true });
    render(await DashboardContent());
    expect(screen.queryByRole("link", { name: "Your AI key" })).toBeNull();
  });
});
