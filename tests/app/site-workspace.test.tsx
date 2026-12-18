import { render, screen, within } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import type { OwnedSite } from "@/lib/dashboard/owned-site";
import { connections, shopifyInstallations, sites, subscriptions } from "@/lib/db/schema";
import { createTestDb } from "../helpers/db";

const state = vi.hoisted(() => ({
  user: null as { id: string; email: string; emailVerified: boolean } | null,
  db: null as unknown,
  site: null as OwnedSite | null,
  pathname: "/sites/s1",
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers(), cookies: async () => ({ get: () => undefined }) }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw new Error(`REDIRECT:${to}`); },
  notFound: () => { throw new Error("NOT_FOUND"); },
  usePathname: () => state.pathname,
}));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: async () => state.user }));
vi.mock("@/lib/db/client", () => ({ get db() { return state.db; } }));
vi.mock("@/lib/dashboard/owned-site", () => ({ getOwnedSite: async () => state.site }));
vi.mock("@/lib/daily/view", () => ({
  buildSiteView: async () =>
    state.site && {
      siteId: state.site.id, url: state.site.url, domain: state.site.domain, dailyEnabled: false, latestReadout: null,
      scoreTrend: [], missedRun: null, gsc: { state: "connect", property: null, googleEmail: null },
    },
}));
vi.mock("@/lib/gsc/properties", () => ({ listVerifiedProperties: async () => [] }));
vi.mock("@/lib/dashboard/sites", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/dashboard/sites")>()),
  latestAuditFor: async () => null,
}));
vi.mock("@/app/(app)/sites/[siteId]/actions", () => ({ selectGscProperty: async () => {} }));
vi.mock("@/lib/dashboard/search-traffic", () => ({ searchTrafficFor: async () => ({ points: [], huiSince: null }) }));

import { GatedTab } from "@/components/site/gated-tab";
import { OverviewContent } from "@/components/site/overview-content";
import { SettingsContent } from "@/components/site/settings-content";
import { SiteTabs } from "@/components/site/site-tabs";
import { LOCKED_COPY } from "@/components/site/locked-tab";
import { INACTIVE_COPY } from "@/lib/billing/copy";
import { SiteShell } from "@/components/site/site-shell";

const SITE: OwnedSite = { id: "s1", domain: "example.com", url: "https://example.com", timezone: "UTC", dailyHour: 5, dailyEnabled: false, pausedAt: null };
const params = Promise.resolve({ siteId: "s1" });
const searchParams = Promise.resolve({});

let db: Db;
beforeAll(async () => {
  db = await createTestDb();
  state.db = db;
}, 60_000);

beforeEach(async () => {
  await db.delete(subscriptions);
  // A store's plan is the whole account's: never let one test's paying store unlock the next.
  await db.delete(shopifyInstallations);
  vi.stubEnv("HUI_BETA_EMAILS", "beta@example.com");
  state.user = { id: "u1", email: "me@example.com", emailVerified: true };
  state.site = SITE;
  state.pathname = "/sites/s1";
});

describe("SiteTabs", () => {
  it("renders the six tabs in order with the right hrefs", () => {
    render(<SiteTabs siteId="s1" />);
    const links = screen.getAllByRole("link");
    expect(links.map((l) => l.textContent)).toEqual(["Overview", "Rankings", "Daily loop", "Review queue", "Articles", "Settings"]);
    expect(links.map((l) => l.getAttribute("href"))).toEqual([
      "/sites/s1", "/sites/s1/rankings", "/sites/s1/loop", "/sites/s1/queue", "/sites/s1/articles", "/sites/s1/settings",
    ]);
  });

  it("marks only the current tab with aria-current=page", () => {
    state.pathname = "/sites/s1/queue";
    render(<SiteTabs siteId="s1" />);
    const current = screen.getAllByRole("link").filter((l) => l.getAttribute("aria-current") === "page");
    expect(current.map((l) => l.textContent)).toEqual(["Review queue"]);
  });

  it("marks Overview on the bare site path", () => {
    render(<SiteTabs siteId="s1" />);
    expect(screen.getByRole("link", { name: "Overview" }).getAttribute("aria-current")).toBe("page");
  });
});

describe("layout shell", () => {
  it("renders the domain heading and tabs for the owner", async () => {
    render(await SiteShell({ params, children: <p>child</p> }));
    expect(screen.getByRole("heading", { name: "example.com" })).toBeTruthy();
    expect(within(screen.getByRole("navigation", { name: "Site sections" })).getAllByRole("link")).toHaveLength(6);
    expect(screen.getByRole("link", { name: "All sites" }).getAttribute("href")).toBe("/dashboard");
    expect(screen.getByText("child")).toBeTruthy();
  });

  it("404s a non-owner or malformed id", async () => {
    state.site = null;
    await expect(SiteShell({ params, children: <p>child</p> })).rejects.toThrow("NOT_FOUND");
  });
});

describe("ownership on every tab", () => {
  it.each([
    ["overview", () => OverviewContent({ params })],
    ["settings", () => SettingsContent({ params, searchParams })],
    ["rankings", () => GatedTab({ params, slug: "rankings", title: "Rankings" })],
    ["loop", () => GatedTab({ params, slug: "loop", title: "Daily loop" })],
    ["queue", () => GatedTab({ params, slug: "queue", title: "Review queue" })],
    ["articles", () => GatedTab({ params, slug: "articles", title: "Articles" })],
  ])("%s: a non-owner or malformed id gets notFound", async (_n, run) => {
    state.site = null;
    await expect(run()).rejects.toThrow("NOT_FOUND");
  });

  it.each([
    ["overview", () => OverviewContent({ params }), "/sites/s1"],
    ["settings", () => SettingsContent({ params, searchParams }), "/sites/s1/settings"],
    ["queue", () => GatedTab({ params, slug: "queue", title: "Review queue" }), "/sites/s1/queue"],
  ])("%s: signed-out redirects to sign-in with next", async (_n, run, path) => {
    state.user = null;
    await expect(run()).rejects.toThrow(`REDIRECT:/sign-in?next=${encodeURIComponent(path)}`);
  });
});

describe("Overview and Settings", () => {
  it("Overview renders the empty readout state", async () => {
    render(await OverviewContent({ params }));
    expect(screen.getByText("Daily checks are not turned on for this site.")).toBeTruthy();
  });

  it("Settings shows the site URL and the Search Console card", async () => {
    render(await SettingsContent({ params, searchParams }));
    expect(screen.getByText("https://example.com")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Connect Search Console" })).toBeTruthy();
  });
});

describe("gated tabs", () => {
  it.each([["Rankings"], ["Daily loop"], ["Review queue"], ["Articles"]])("%s shows the locked copy and a See plans link to an owner with nothing", async (title) => {
    render(await GatedTab({ params, slug: "x", title, children: <p>hidden body</p> }));
    expect(screen.getByRole("heading", { name: title })).toBeTruthy();
    expect(screen.getByText(LOCKED_COPY)).toBeTruthy();
    expect(screen.getByRole("link", { name: "See plans" }).getAttribute("href")).toBe("/pricing");
    expect(screen.queryByRole("link", { name: "Reactivate" })).toBeNull();
    expect(screen.queryByText("hidden body")).toBeNull();
  });

  it("locked copy is exact", () => {
    expect(LOCKED_COPY).toBe("This is part of a paid plan.");
    expect(INACTIVE_COPY).toBe("Your plan is inactive. Your data is kept.");
  });

  it("a beta user sees the tab body instead", async () => {
    state.user = { id: "u2", email: "Beta@Example.com", emailVerified: true };
    render(await GatedTab({ params, slug: "queue", title: "Review queue", children: <p>Coming next: HUI will propose fixes here for you to approve.</p> }));
    expect(screen.getByText("Coming next: HUI will propose fixes here for you to approve.")).toBeTruthy();
    expect(screen.queryByText(LOCKED_COPY)).toBeNull();
  });

  it("an owner with an active Starter subscription (not beta) sees the tab body", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "u1", status: "active", plan: "starter", interval: "month" });
    render(await GatedTab({ params, slug: "loop", title: "Daily loop", children: <p>loop body</p> }));
    expect(screen.getByText("loop body")).toBeTruthy();
    expect(screen.queryByText(LOCKED_COPY)).toBeNull();
  });

  it("an account whose plan is billed by Shopify gets unlocked tabs on every site", async () => {
    const [site] = await db.insert(sites).values({ accountId: "u1", url: "https://hui-dev-test.example", domain: "hui-dev-test.example" }).returning();
    await db.insert(shopifyInstallations).values({ shopDomain: "hui-dev-test.myshopify.com", appId: "id", status: "active", installedAt: new Date(), billingStatus: "active", billingPlan: "starter" });
    await db.insert(connections).values({ siteId: site.id, platform: "shopify", status: "active", shopDomain: "hui-dev-test.myshopify.com", secretEnc: "", capabilities: [] });
    state.site = { ...SITE, id: site.id, url: site.url, domain: site.domain };
    const own = Promise.resolve({ siteId: site.id });
    render(await GatedTab({ params: own, slug: "loop", title: "Daily loop", children: <p>loop body</p> }));
    expect(screen.getByText("loop body")).toBeTruthy();
    expect(screen.queryByText(LOCKED_COPY)).toBeNull();
    // One plan per account: another site of the same account is unlocked too.
    state.site = SITE;
    render(await GatedTab({ params, slug: "queue", title: "Review queue", children: <p>queue body</p> }));
    expect(screen.getByText("queue body")).toBeTruthy();
    // Settings shows the Connection card unlocked for the store's site.
    state.site = { ...SITE, id: site.id, url: site.url, domain: site.domain };
    render(await SettingsContent({ params: own, searchParams }));
    expect(screen.getByRole("heading", { name: "AI key" })).toBeTruthy();
  });

  it.each(["canceled", "unpaid"])("an owner with a %s subscription sees the inactive copy and Reactivate", async (status) => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "u1", status, plan: "starter", interval: "month" });
    render(await GatedTab({ params, slug: "loop", title: "Daily loop", children: <p>loop body</p> }));
    expect(screen.getByText(/Your plan is inactive\. Your data is kept\./)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Reactivate" }).getAttribute("href")).toBe("/dashboard/billing");
    expect(screen.queryByRole("link", { name: "See plans" })).toBeNull();
    expect(screen.queryByText("loop body")).toBeNull();
  });
});
