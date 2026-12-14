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
  gscConnected: false, latestAuditRunId: null, paused: false,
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
    const a = render(await DashboardContent({ add: { reason: "site_limit", limit: "10" } }));
    expect(screen.getByRole("alert").textContent).toBe("Your plan includes 10 sites. Upgrade to add more.");
    expect(screen.getByRole("link", { name: "Upgrade to add more" }).getAttribute("href")).toBe("/dashboard/billing");
    a.unmount();
    const one = render(await DashboardContent({ add: { reason: "site_limit", limit: "1" } }));
    expect(screen.getByRole("alert").textContent).toBe("Your plan includes 1 site. Upgrade to add more.");
    one.unmount();
    const np = render(await DashboardContent({ add: { reason: "no_plan" } }));
    expect(screen.getByRole("alert").textContent).toBe("Adding sites needs a plan. Choose a plan.");
    expect(screen.getByRole("link", { name: "Choose a plan" }).getAttribute("href")).toBe("/dashboard/billing");
    np.unmount();
    const b = render(await DashboardContent({ add: { reason: "invalid_url" } }));
    expect(screen.getByRole("alert").textContent).toBe("That doesn't look like a website address.");
    b.unmount();
    const c = render(await DashboardContent({ add: { reason: "already_added", site: "s9" } }));
    expect(screen.getByRole("link", { name: "Open it" }).getAttribute("href")).toBe("/sites/s9");
    c.unmount();
    render(await DashboardContent({ add: { reason: "bogus" } }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("confirm_extra_site shows the price and a form that resubmits the url with confirmExtraSite=1", async () => {
    getSessionUser.mockResolvedValue({ id: "u2", email: "beta@example.com" });
    listSiteCards.mockResolvedValue([site]);
    const { container } = render(await DashboardContent({ add: { reason: "confirm_extra_site", url: "eleven.com" } }));
    expect(screen.getByRole("alert").textContent).toBe("Adding this site costs $19/mo ($190/yr on annual), prorated. Add it?");
    const button = screen.getByRole("button", { name: "Add it" });
    const confirmForm = button.closest("form")!;
    expect((confirmForm.querySelector('input[name="url"]') as HTMLInputElement).value).toBe("eleven.com");
    expect((confirmForm.querySelector('input[name="confirmExtraSite"]') as HTMLInputElement).value).toBe("1");
    expect(container.querySelectorAll("form")).toHaveLength(2);
  });

  it("confirm_extra_site without a url shows no confirmation", async () => {
    getSessionUser.mockResolvedValue({ id: "u2", email: "beta@example.com" });
    listSiteCards.mockResolvedValue([site]);
    render(await DashboardContent({ add: { reason: "confirm_extra_site" } }));
    expect(screen.queryByRole("button", { name: "Add it" })).toBeNull();
  });

  it("a paused site card says why", async () => {
    getSessionUser.mockResolvedValue({ id: "u1", email: "me@example.com" });
    listSiteCards.mockResolvedValue([{ ...site, paused: true }, { ...site, siteId: "s2", domain: "other.com" }]);
    render(await DashboardContent());
    expect(screen.getAllByText("Paused: over your plan's site limit")).toHaveLength(1);
  });
});
