import { fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, describe, expect, it } from "vitest";
import { niceMax, SearchTrafficChart, windowDays } from "@/components/site/search-traffic-chart";

beforeAll(() => {
  // jsdom has no layout: report a fixed width so the panels render.
  globalThis.ResizeObserver = class {
    constructor(private cb: ResizeObserverCallback) {}
    observe() {
      this.cb([{ contentRect: { width: 600 } } as ResizeObserverEntry], this as unknown as ResizeObserver);
    }
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

const day = (date: string, clicks: number, impressions: number) => ({ date, clicks, impressions });
const points = Array.from({ length: 60 }, (_, i) => day(new Date(Date.UTC(2026, 9, 1 + i)).toISOString().slice(0, 10), i, i * 10));

describe("windowDays", () => {
  it("ends on the newest stored day and marks missing days as gaps", () => {
    const days = windowDays([day("2026-12-01", 1, 10), day("2026-12-03", 3, 30)], 4);
    expect(days.map((d) => d.date)).toEqual(["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03"]);
    expect(days.map((d) => d.clicks)).toEqual([null, 1, null, 3]);
  });
});

describe("niceMax", () => {
  it("rounds up to 1, 2 or 5 times a power of ten", () => {
    expect(niceMax(0)).toBe(1);
    expect(niceMax(7)).toBe(10);
    expect(niceMax(130)).toBe(200);
    expect(niceMax(4100)).toBe(5000);
  });
});

describe("SearchTrafficChart", () => {
  it("shows the last 30 days by default and totals each metric", () => {
    render(<SearchTrafficChart traffic={{ points, huiSince: "2026-11-15" }} />);
    // Last 30 of 60 days: clicks 30..59, impressions ten times that.
    expect(screen.getByRole("button", { name: /Clicks/ }).textContent).toContain("1,335");
    expect(screen.getByRole("button", { name: /Impressions/ }).textContent).toContain("13,350");
    expect(screen.getAllByRole("img")).toHaveLength(2);
    expect(screen.getByText("With HUI, since Nov 15")).toBeTruthy();
  });

  it("changes the window", () => {
    render(<SearchTrafficChart traffic={{ points, huiSince: null }} />);
    fireEvent.change(screen.getByRole("combobox", { name: "Time range" }), { target: { value: "7" } });
    // Days 53..59.
    expect(screen.getByRole("button", { name: /Clicks/ }).textContent).toContain("392");
  });

  it("turns each line on and off", () => {
    render(<SearchTrafficChart traffic={{ points, huiSince: null }} />);
    const clicks = screen.getByRole("button", { name: /Clicks/ });
    fireEvent.click(clicks);
    expect(clicks.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getAllByRole("img")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: /Impressions/ }));
    expect(screen.queryAllByRole("img")).toHaveLength(0);
    expect(screen.getByText("Turn on Impressions or Clicks to see the chart.")).toBeTruthy();
  });

  it("draws the days since HUI turned on in brand green", () => {
    const { container } = render(<SearchTrafficChart traffic={{ points, huiSince: "2026-11-15" }} />);
    const strokes = [...container.querySelectorAll("polyline")].map((p) => p.getAttribute("stroke"));
    expect(strokes).toContain("var(--color-fog-400)");
    expect(strokes).toContain("var(--color-accent-500)");
  });
});
