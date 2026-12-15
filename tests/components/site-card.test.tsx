import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SiteCard } from "@/components/dashboard/site-card";
import type { SiteCard as Data } from "@/lib/dashboard/sites";

function card(over: Partial<Data> = {}): Data {
  return {
    siteId: "s1", domain: "example.com",
    score: { value: 72, partial: false, source: "daily", at: "2026-12-12" },
    scoreReason: null,
    daily: { enabled: true, lastRunStatus: "succeeded", lastRunAt: "2026-12-12T08:00:00.000Z", missed: false },
    gscConnected: true, paused: false, toReview: 0, articlesWaiting: 0,
    ...over,
  };
}
const renderCard = (c: Data) => render(<ul><SiteCard card={c} /></ul>);

describe("SiteCard", () => {
  it("shows domain, score, daily status, GSC state and links", () => {
    renderCard(card());
    expect(screen.getByRole("link", { name: "example.com" }).getAttribute("href")).toBe("/sites/s1");
    expect(screen.getByText("72")).toBeTruthy();
    expect(screen.getByText(/Daily checks on, last run succeeded/)).toBeTruthy();
    expect(screen.getByText("Search Console connected")).toBeTruthy();
    // The audit report link lives in the site's Overview tab, not on the dashboard.
    expect(screen.queryByRole("link", { name: "View report" })).toBeNull();
    expect(screen.queryByText(/Missed/)).toBeNull();
  });

  it("renders a null score as No score today with its reason, never 0", () => {
    renderCard(card({ score: { value: null, partial: false, source: "daily", at: "2026-12-12" }, scoreReason: "HUI couldn't reach the site" }));
    expect(screen.getByText("No score today")).toBeTruthy();
    expect(screen.getByText("HUI couldn't reach the site")).toBeTruthy();
    expect(screen.queryByText("0")).toBeNull();
  });

  it("audit-sourced null score reads No score (not today)", () => {
    renderCard(card({ score: { value: null, partial: false, source: "audit", at: "2026-12-12" }, scoreReason: "HUI couldn't reach the site" }));
    expect(screen.getByText("No score")).toBeTruthy();
    expect(screen.queryByText("No score today")).toBeNull();
  });

  it("says not measured when a null score has no reason", () => {
    renderCard(card({ score: { value: null, partial: false, source: "daily", at: "2026-12-12" }, scoreReason: null }));
    expect(screen.getByText("No score today")).toBeTruthy();
    expect(screen.getByText("Not measured")).toBeTruthy();
  });

  it("renders Not scored yet when never scored", () => {
    renderCard(card({ score: null, gscConnected: false, daily: { enabled: false, lastRunStatus: null, lastRunAt: null, missed: false } }));
    expect(screen.getByText("Not scored yet")).toBeTruthy();
    expect(screen.getByText("Search Console not connected")).toBeTruthy();
    expect(screen.getByText("Daily checks off")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "View report" })).toBeNull();
  });

  it("warns on a missed daily run", () => {
    renderCard(card({ daily: { enabled: true, lastRunStatus: "succeeded", lastRunAt: "2026-12-10", missed: true } }));
    expect(screen.getByRole("alert").textContent).toMatch(/Missed/);
  });

  it("shows the paused badge only on a paused site", () => {
    const { unmount } = renderCard(card());
    expect(screen.queryByText("Paused: over your plan's site limit")).toBeNull();
    unmount();
    renderCard(card({ paused: true }));
    expect(screen.getByText("Paused: over your plan's site limit")).toBeTruthy();
  });

  it("links N to review to the queue when items wait", () => {
    renderCard(card({ toReview: 3 }));
    expect(screen.getByRole("link", { name: "3 to review" }).getAttribute("href")).toBe("/sites/s1/queue");
  });

  it("links the ready article count to the articles tab", () => {
    renderCard(card({ articlesWaiting: 2 }));
    expect(screen.getByRole("link", { name: "2 articles to review" }).getAttribute("href")).toBe("/sites/s1/articles");
    renderCard(card({ articlesWaiting: 1 }));
    expect(screen.getByRole("link", { name: "1 article to review" })).toBeTruthy();
  });

  it("nothing waiting: no review line", () => {
    renderCard(card());
    expect(screen.queryByText(/to review/)).toBeNull();
  });
});
