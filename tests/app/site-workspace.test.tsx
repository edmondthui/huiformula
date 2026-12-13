import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OwnedSite } from "@/lib/dashboard/owned-site";

const state = vi.hoisted(() => ({
  user: null as { id: string; email: string } | null,
  site: null as OwnedSite | null,
  pathname: "/sites/s1",
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw new Error(`REDIRECT:${to}`); },
  notFound: () => { throw new Error("NOT_FOUND"); },
  usePathname: () => state.pathname,
}));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: async () => state.user }));
vi.mock("@/lib/db/client", () => ({ db: {} }));
vi.mock("@/lib/dashboard/owned-site", () => ({ getOwnedSite: async () => state.site }));
vi.mock("@/lib/daily/view", () => ({
  buildSiteView: async () =>
    state.site && {
      siteId: state.site.id, url: state.site.url, domain: state.site.domain, dailyEnabled: false, latestReadout: null,
      scoreTrend: [], missedRun: null, gsc: { state: "connect", property: null, googleEmail: null },
    },
}));
vi.mock("@/lib/gsc/properties", () => ({ listVerifiedProperties: async () => [] }));
vi.mock("@/app/sites/[siteId]/actions", () => ({ selectGscProperty: async () => {} }));

import { GatedTab, ComingNext } from "@/components/site/gated-tab";
import { OverviewContent } from "@/components/site/overview-content";
import { SettingsContent } from "@/components/site/settings-content";
import { SiteTabs } from "@/components/site/site-tabs";
import { LOCKED_COPY } from "@/components/site/locked-tab";
import { SiteShell } from "@/components/site/site-shell";

const SITE: OwnedSite = { id: "s1", domain: "example.com", url: "https://example.com", timezone: "UTC", dailyHour: 5, dailyEnabled: false };
const params = Promise.resolve({ siteId: "s1" });
const searchParams = Promise.resolve({});

beforeEach(() => {
  vi.stubEnv("HUI_BETA_EMAILS", "beta@example.com");
  state.user = { id: "u1", email: "me@example.com" };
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
    expect(screen.getAllByRole("link")).toHaveLength(6);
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
  it.each([["Rankings"], ["Daily loop"], ["Review queue"], ["Articles"]])("%s shows the locked copy to a non-beta user", async (title) => {
    render(await GatedTab({ params, slug: "x", title, children: <ComingNext>hidden body</ComingNext> }));
    expect(screen.getByRole("heading", { name: title })).toBeTruthy();
    expect(screen.getByText(LOCKED_COPY)).toBeTruthy();
    expect(screen.queryByText("hidden body")).toBeNull();
  });

  it("locked copy is exact", () => {
    expect(LOCKED_COPY).toBe("This is part of the HUI beta. Ask hello@postearthholdings.com to join.");
  });

  it("a beta user sees the tab body instead", async () => {
    state.user = { id: "u2", email: "Beta@Example.com" };
    render(await GatedTab({ params, slug: "queue", title: "Review queue", children: <ComingNext>Coming next: HUI will propose fixes here for you to approve.</ComingNext> }));
    expect(screen.getByText("Coming next: HUI will propose fixes here for you to approve.")).toBeTruthy();
    expect(screen.queryByText(LOCKED_COPY)).toBeNull();
  });
});
