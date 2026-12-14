import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db/client";
import { subscriptions } from "@/lib/db/schema";
import { createTestDb } from "../helpers/db";

const state = vi.hoisted(() => ({ db: null as unknown, user: null as { id: string; email: string; emailVerified: boolean } | null }));
const refresh = vi.hoisted(() => vi.fn());
class Redirect extends Error { constructor(readonly to: string) { super(to); } }
vi.mock("@/lib/db/client", () => ({ get db() { return state.db; } }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/auth/auth", () => ({ getSessionUser: async () => state.user }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw new Redirect(to); },
  useRouter: () => ({ refresh }),
}));

import { ConfirmingPayment } from "@/components/billing/confirming-payment";
import { BillingSuccessContent } from "@/components/billing/success";

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  state.db = db;
  state.user = { id: "acct", email: "me@example.com", emailVerified: true };
  refresh.mockReset();
  vi.stubEnv("HUI_BETA_EMAILS", "me@example.com");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("/billing/success", () => {
  it("signed out goes to sign-in", async () => {
    state.user = null;
    await expect(BillingSuccessContent()).rejects.toMatchObject({ to: "/sign-in?next=/billing/success" });
  });

  it("no mirror row yet (webhook not landed): confirming, never 'no plan', even for a beta email", async () => {
    render(await BillingSuccessContent());
    expect(screen.getByText("Confirming your payment…")).toBeTruthy();
    expect(screen.queryByText(/You're on/)).toBeNull();
    expect(screen.queryByText(/no plan/i)).toBeNull();
  });

  it("a non-access mirror row (incomplete) still says confirming", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "incomplete", plan: "pro", interval: "month" });
    render(await BillingSuccessContent());
    expect(screen.getByText("Confirming your payment…")).toBeTruthy();
  });

  it("active mirror row: You're on Pro. with a dashboard link", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "acct", status: "active", plan: "pro", interval: "month" });
    render(await BillingSuccessContent());
    expect(screen.getByText("You're on Pro.")).toBeTruthy();
    expect(screen.getByRole("link", { name: /dashboard/i }).getAttribute("href")).toBe("/dashboard");
  });

  it("another account's active row does not count", async () => {
    await db.insert(subscriptions).values({ id: "sub_1", accountId: "someone-else", status: "active", plan: "agency", interval: "year" });
    render(await BillingSuccessContent());
    expect(screen.getByText("Confirming your payment…")).toBeTruthy();
  });
});

describe("ConfirmingPayment", () => {
  it("refreshes every 3 s for up to 60 s, then shows the taking-longer copy", () => {
    vi.useFakeTimers();
    render(<ConfirmingPayment />);
    expect(screen.getByText("Confirming your payment…")).toBeTruthy();
    act(() => { vi.advanceTimersByTime(3000); });
    expect(refresh).toHaveBeenCalledTimes(1);
    act(() => { vi.advanceTimersByTime(57_000); });
    expect(refresh).toHaveBeenCalledTimes(20);
    expect(screen.getByText("This is taking longer than usual. Your payment is safe; refresh in a minute or email hello@huiformula.com.")).toBeTruthy();
    act(() => { vi.advanceTimersByTime(30_000); });
    expect(refresh).toHaveBeenCalledTimes(20);
  });
});
