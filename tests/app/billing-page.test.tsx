import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { sites, subscriptions } from "@/lib/db/schema";
import { createTestDb } from "../helpers/db";

const state = vi.hoisted(() => ({ db: null as unknown, user: null as { id: string; email: string; emailVerified: boolean } | null }));
class Redirect extends Error { constructor(readonly to: string) { super(to); } }
vi.mock("@/lib/db/client", () => ({ get db() { return state.db; } }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: async () => state.user }));
vi.mock("next/navigation", () => ({ redirect: (to: string) => { throw new Redirect(to); } }));
vi.mock("@/app/billing/actions", () => ({ openBillingPortal: async () => {} }));

import { BillingOverview } from "@/components/billing/overview";

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  state.db = db;
  state.user = { id: "acct", email: "me@example.com", emailVerified: true };
  vi.stubEnv("HUI_BETA_EMAILS", "beta@example.com");
});
afterEach(() => vi.unstubAllEnvs());

const addSites = (n: number, paused = 0) =>
  db.insert(sites).values([
    ...Array.from({ length: n }, (_, i) => ({ accountId: "acct", url: `https://s${i}.com`, domain: `s${i}.com` })),
    ...Array.from({ length: paused }, (_, i) => ({ accountId: "acct", url: `https://p${i}.com`, domain: `p${i}.com`, pausedAt: new Date() })),
  ]);

describe("/dashboard/billing", () => {
  it("signed out goes to sign-in", async () => {
    state.user = null;
    await expect(BillingOverview()).rejects.toMatchObject({ to: "/sign-in?next=/dashboard/billing" });
  });

  it("no plan: links to the plan picker, no Manage billing button", async () => {
    render(await BillingOverview());
    expect(screen.getByRole("link", { name: /choose a plan/i }).getAttribute("href")).toBe("/pricing");
    expect(screen.queryByRole("button", { name: "Manage billing" })).toBeNull();
  });

  it("beta: no billing needed", async () => {
    state.user = { id: "acct", email: "beta@example.com", emailVerified: true };
    render(await BillingOverview());
    expect(screen.getByText("You're in the HUI beta. No billing needed.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Manage billing" })).toBeNull();
  });

  it("pro: plan, interval, status, renewal date, N of L sites, Manage billing", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "pro", interval: "year", currentPeriodEnd: new Date("2027-03-05T12:00:00Z") });
    await addSites(3, 1);
    render(await BillingOverview());
    expect(screen.getByText("Pro")).toBeTruthy();
    expect(screen.getByText("Annual")).toBeTruthy();
    expect(screen.getByText("Active")).toBeTruthy();
    expect(screen.getByText(/March 5, 2027/)).toBeTruthy();
    expect(screen.getByText("3 of 5 sites")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Manage billing" })).toBeTruthy();
  });

  it("past_due shows the payment-failed line", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "past_due", plan: "starter", interval: "month" });
    render(await BillingOverview());
    expect(screen.getByText("Payment failed — update your card")).toBeTruthy();
  });

  it("agency shows included + extra sites", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "agency", interval: "month", extraSites: 4 });
    await addSites(14);
    render(await BillingOverview());
    expect(screen.getByText("14 sites (10 included + 4 extra)")).toBeTruthy();
  });

  it("agency with extra sites: plan and interval changes go through support (the Portal can't switch a multi-product subscription)", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "agency", interval: "year", extraSites: 2 });
    await addSites(12);
    render(await BillingOverview());
    expect(screen.getByText("To change your plan or billing period, email hello@huiformula.com. You can still cancel or update your card in Manage billing.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Manage billing" })).toBeTruthy();
  });

  it.each([
    ["agency without extra sites", "agency", 0],
    ["pro", "pro", 0],
  ] as const)("%s: no support line (the Portal can switch plans)", async (_n, plan, extraSites) => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan, interval: "month", extraSites });
    render(await BillingOverview());
    expect(screen.queryByText(/To change your plan or billing period/)).toBeNull();
  });

  it("cancel at period end says when it ends", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "pro", interval: "month", currentPeriodEnd: new Date("2027-01-10T12:00:00Z"), cancelAtPeriodEnd: true });
    render(await BillingOverview());
    expect(screen.getByText(/Ends on January 10, 2027/)).toBeTruthy();
  });
});
