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
vi.mock("@/lib/dashboard/sites", () => ({ listSiteCards: () => listSiteCards() }));

const site: SiteCard = {
  siteId: "s1", domain: "example.com", score: null, scoreReason: null,
  daily: { enabled: false, lastRunStatus: null, lastRunAt: null, missed: false },
  gscConnected: false, latestAuditRunId: null,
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
});
