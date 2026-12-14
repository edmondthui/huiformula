import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DashboardContent } from "@/components/dashboard/dashboard-content";
import type { SiteCard } from "@/lib/dashboard/sites";

const getSessionUser = vi.fn();
const listSiteCards = vi.fn<() => Promise<SiteCard[]>>();
class Redirect extends Error { constructor(readonly to: string) { super(to); } }
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/navigation", () => ({ redirect: (to: string) => { throw new Redirect(to); } }));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: (h: Headers) => getSessionUser(h) }));
vi.mock("@/lib/db/client", () => ({ db: {} }));
vi.mock("@/app/dashboard/actions", () => ({ addSite: async () => {} }));
vi.mock("@/lib/dashboard/sites", () => ({ listSiteCards: () => listSiteCards() }));

const site: SiteCard = {
  siteId: "s1", domain: "example.com", score: null, scoreReason: null,
  daily: { enabled: false, lastRunStatus: null, lastRunAt: null, missed: false },
  gscConnected: false, latestAuditRunId: null, toReview: 0,
};

beforeEach(() => {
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

  it("shows the empty state with the free-audit link to a non-beta user", async () => {
    getSessionUser.mockResolvedValue({ id: "u1", email: "me@example.com" });
    listSiteCards.mockResolvedValue([]);
    render(await DashboardContent());
    expect(screen.getByText("Audit your first site")).toBeTruthy();
    expect(screen.getByRole("link", { name: /free audit/i }).getAttribute("href")).toBe("/#audit");
  });

  it("shows no free-audit link to a beta user with no sites", async () => {
    getSessionUser.mockResolvedValue({ id: "u2", email: "Beta@Example.com" });
    listSiteCards.mockResolvedValue([]);
    render(await DashboardContent());
    expect(screen.getByText("Audit your first site")).toBeTruthy();
    expect(screen.queryByRole("link", { name: /free audit/i })).toBeNull();
  });

  it("lists a card per site, linking to the site page", async () => {
    getSessionUser.mockResolvedValue({ id: "u1", email: "me@example.com" });
    listSiteCards.mockResolvedValue([site, { ...site, siteId: "s2", domain: "other.com" }]);
    render(await DashboardContent());
    expect(screen.getByRole("link", { name: "example.com" }).getAttribute("href")).toBe("/sites/s1");
    expect(screen.getByRole("link", { name: "other.com" }).getAttribute("href")).toBe("/sites/s2");
  });

  it("beta users get the add-site form (empty state and above the list); non-beta users do not", async () => {
    getSessionUser.mockResolvedValue({ id: "u2", email: "beta@example.com" });
    listSiteCards.mockResolvedValue([]);
    const first = render(await DashboardContent());
    expect(screen.getByLabelText("Add a site")).toBeTruthy();
    first.unmount();
    listSiteCards.mockResolvedValue([site]);
    const second = render(await DashboardContent());
    expect(screen.getByLabelText("Add a site")).toBeTruthy();
    second.unmount();
    getSessionUser.mockResolvedValue({ id: "u1", email: "me@example.com" });
    render(await DashboardContent());
    expect(screen.queryByLabelText("Add a site")).toBeNull();
  });

  it("shows the refusal copy for ?add=<reason>, and links an already added site", async () => {
    getSessionUser.mockResolvedValue({ id: "u2", email: "beta@example.com" });
    listSiteCards.mockResolvedValue([site]);
    const a = render(await DashboardContent({ add: { reason: "site_limit" } }));
    expect(screen.getByRole("alert").textContent).toBe("Beta accounts can have up to 10 sites.");
    a.unmount();
    const b = render(await DashboardContent({ add: { reason: "invalid_url" } }));
    expect(screen.getByRole("alert").textContent).toBe("That doesn't look like a website address.");
    b.unmount();
    const c = render(await DashboardContent({ add: { reason: "already_added", site: "s9" } }));
    expect(screen.getByRole("link", { name: "Open it" }).getAttribute("href")).toBe("/sites/s9");
    c.unmount();
    render(await DashboardContent({ add: { reason: "bogus" } }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("links Your AI key for beta users only", async () => {
    getSessionUser.mockResolvedValue({ id: "u2", email: "beta@example.com" });
    listSiteCards.mockResolvedValue([site]);
    const a = render(await DashboardContent());
    expect(screen.getByRole("link", { name: "Your AI key" }).getAttribute("href")).toBe("/account/ai");
    a.unmount();
    getSessionUser.mockResolvedValue({ id: "u1", email: "me@example.com" });
    render(await DashboardContent());
    expect(screen.queryByRole("link", { name: "Your AI key" })).toBeNull();
  });
});
