import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { GscCard, parseGscFlash, sortProperties, visibleFlash } from "@/components/site/gsc-card";
import { DailyReadoutView, MissedRunBanner, ScoreTrend, formatDate } from "@/components/site/readout";
import type { DailyReadout } from "@/lib/daily/readout-types";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), replace: vi.fn() }) }));

const categories = { technical: 90, content: 80, onPage: 70, schema: 60, performance: null, aiReadiness: 50, images: 40 };
function readout(over: Partial<DailyReadout> = {}): DailyReadout {
  return {
    localDate: "2026-12-13", full: false, baseline: false, reachability: "ok", changes: [], regressions: [],
    checks: { newFindings: [], resolvedCodes: ["missing-title|https://example.com/a?x=1|2"], keys: [] },
    gsc: null, gscNotMeasured: "No Search Console data",
    score: { score: 71, partial: true, categories, carried: [{ category: "content", from: "2026-12-01T10:00:00.000Z" }, { category: "aiReadiness", from: "2026-12-02" }] },
    notMeasured: [{ what: "Speed", reason: "PageSpeed is not configured" }],
    stats: {} as DailyReadout["stats"],
    ...over,
  };
}
const noop = () => {};

describe("DailyReadoutView", () => {
  it("renders a null performance as Not measured, never 0", () => {
    render(<DailyReadoutView readout={readout()} />);
    const row = within(screen.getByRole("region", { name: "Today's score" })).getByText("Speed").closest("li")!;
    expect(row).toHaveTextContent("Not measured");
    expect(row.textContent).not.toMatch(/\b0\b/);
  });

  it("labels partial and carried categories, formatting ISO and date-only sources", () => {
    render(<DailyReadoutView readout={readout()} />);
    expect(screen.getByText("Partial")).toBeInTheDocument();
    expect(screen.getByText("carried from audit on Dec 1, 2026")).toBeInTheDocument();
    expect(screen.getByText("carried from audit on Dec 2, 2026")).toBeInTheDocument();
    expect(formatDate("2026-12-13")).toBe("Dec 13, 2026");
  });

  it("null score shows No score today with the reachability reason, not 0", () => {
    render(<DailyReadoutView readout={readout({ reachability: "unreachable", score: { score: null, partial: true, categories, carried: [] } })} />);
    expect(screen.getByText("No score today")).toBeInTheDocument();
    expect(screen.getByText(/could not reach your site/i)).toBeInTheDocument();
  });

  it("a password-locked storefront's headline says so and points to Settings, not a blocked crawler", () => {
    const LOCKED = "This store's storefront is behind a password. Enter the storefront password (Shopify admin → Online Store → Preferences) so HUI can read your pages.";
    const { unmount } = render(
      <DailyReadoutView
        readout={readout({ reachability: "blocked", notMeasured: [{ what: "Site checks", reason: LOCKED }], score: { score: null, partial: true, categories, carried: [] } })}
      />,
    );
    expect(screen.getByText(/storefront is password-protected/i)).toBeInTheDocument();
    expect(screen.getByText(/storefront is password-protected/i).textContent).toMatch(/Settings/);
    expect(screen.queryByText(/blocked HUI's crawler/)).toBeNull();
    unmount();
    // Any other block keeps its headline.
    render(<DailyReadoutView readout={readout({ reachability: "blocked", score: { score: null, partial: true, categories, carried: [] } })} />);
    expect(screen.getByText(/blocked HUI's crawler/)).toBeInTheDocument();
  });

  it("lists articles ready as links to the article page, and nothing when absent", () => {
    const { unmount } = render(<DailyReadoutView readout={readout()} siteId="s1" />);
    expect(screen.queryByText(/New article ready/)).toBeNull();
    unmount();
    render(<DailyReadoutView readout={readout({ articlesReady: [{ id: "a1", title: "How to dye wool" }] })} siteId="s1" />);
    expect(screen.getByText(/New article ready:/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "How to dye wool" }).getAttribute("href")).toBe("/sites/s1/articles/a1");
  });

  it("says what the autopilot drafted, or why nothing was", () => {
    const { unmount } = render(<DailyReadoutView readout={readout()} siteId="s1" />);
    expect(screen.queryByText(/drafted today|Drafting/)).toBeNull();
    unmount();
    const { unmount: u2 } = render(<DailyReadoutView readout={readout({ articleAutopilot: { outcome: "enqueued", articleId: "a1", title: "How to dye wool" } })} siteId="s1" />);
    expect(screen.getByText(/Drafting:/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "How to dye wool" }).getAttribute("href")).toBe("/sites/s1/articles/a1");
    u2();
    const { unmount: u3 } = render(<DailyReadoutView readout={readout({ articleAutopilot: { outcome: "skipped", reason: "no_topics" } })} siteId="s1" />);
    expect(screen.getByText("No article drafted today: no accepted topics left.")).toBeInTheDocument();
    u3();
    render(<DailyReadoutView readout={readout({ articleAutopilot: { outcome: "skipped", reason: "article_cap" } })} siteId="s1" />);
    expect(screen.getByText("No article drafted today: this month's article limit is reached.")).toBeInTheDocument();
  });

  it("splits resolved keys on the first pipe only", () => {
    render(<DailyReadoutView readout={readout()} />);
    expect(screen.getByText("missing-title")).toBeInTheDocument();
    expect(screen.getByText("https://example.com/a?x=1|2")).toBeInTheDocument();
  });

  it("GSC headline with no previous period never renders '0 →'", () => {
    const gsc = { hasData: true, clicks: { current: 12, previous: null }, impressions: { current: 300, previous: 200 }, lostQueries: [], quickWins: [], contentGaps: [] };
    render(<DailyReadoutView readout={readout({ gsc })} />);
    expect(screen.getByText(/No previous-period data/)).toBeInTheDocument();
    expect(screen.getByText(/200 → 300/)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/(^|\D)0\s*→/);
  });

  it("shows Applied automatically only when HUI applied something on its own", () => {
    const { unmount } = render(<DailyReadoutView readout={readout()} />);
    expect(screen.queryByText("Applied automatically")).not.toBeInTheDocument();
    unmount();
    render(<DailyReadoutView readout={readout({ autoApplied: [] })} />);
    expect(screen.queryByText("Applied automatically")).not.toBeInTheDocument();
  });

  it("lists automatically applied changes with their page", () => {
    render(<DailyReadoutView readout={readout({ autoApplied: [{ id: "i1", type: "meta_description", url: "https://example.com/a" }] })} />);
    const section = screen.getByRole("region", { name: "Applied automatically" });
    expect(section).toHaveTextContent("Meta description");
    expect(section).toHaveTextContent("https://example.com/a");
  });

  it("sections are collapsed by default", () => {
    const { container } = render(<DailyReadoutView readout={readout()} />);
    const details = container.querySelectorAll("details");
    expect(details.length).toBeGreaterThan(0);
    details.forEach((d) => expect(d.open).toBe(false));
  });
});

describe("ScoreTrend / MissedRunBanner", () => {
  it("null scores are gaps: not plotted", () => {
    const { container } = render(
      <ScoreTrend trend={[{ localDate: "a", score: 70, partial: false }, { localDate: "b", score: null, partial: true }, { localDate: "c", score: 80, partial: false }]} />,
    );
    expect(container.querySelectorAll("circle")).toHaveLength(2);
    expect(container.querySelectorAll("polyline")).toHaveLength(0);
    expect(screen.getByRole("img")).toHaveAccessibleName("Daily score trend: 2 of 3 days have a score");
  });

  it("banner shows the last failure", () => {
    render(<MissedRunBanner missedRun={{ lastSuccessAt: "2026-12-10T05:00:00.000Z", lastFailure: "HUI could not complete this run." }} />);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("No successful daily run since Dec 10, 2026.");
    expect(alert).toHaveTextContent("HUI could not complete this run.");
  });
});

describe("GscCard", () => {
  const base = { siteId: "s1", domain: "example.com", flash: null, pickAction: noop } as const;
  it("coming soon has no connect link", () => {
    render(<GscCard {...base} gsc={{ state: "coming_soon", property: null, googleEmail: null }} />);
    expect(screen.getByText(/coming soon/i)).toBeInTheDocument();
    expect(screen.queryByRole("link")).toBeNull();
  });
  it("connect links to the GET connect route", () => {
    render(<GscCard {...base} gsc={{ state: "connect", property: null, googleEmail: null }} />);
    expect(screen.getByRole("link", { name: /connect search console/i })).toHaveAttribute("href", "/api/gsc/connect?siteId=s1");
  });
  it("picker lists properties in a form with the site id", () => {
    const { container } = render(<GscCard {...base} gsc={{ state: "pick_property", property: null, googleEmail: "g@example.com" }} properties={["sc-domain:example.com"]} />);
    expect(within(screen.getByRole("combobox")).getByText("sc-domain:example.com")).toBeInTheDocument();
    expect(container.querySelector('input[name="siteId"]')).toHaveValue("s1");
  });
  it("shows the scope_denied copy", () => {
    render(<GscCard {...base} flash={parseGscFlash("scope_denied")} gsc={{ state: "connect", property: null, googleEmail: null }} />);
    expect(screen.getByRole("status")).toHaveTextContent("Google didn't grant Search Console access. Reconnect and leave the Search Console box ticked.");
    expect(parseGscFlash("bogus")).toBeNull();
  });

  it("flash gating: connected/no_property only show for the matching state", () => {
    expect(visibleFlash("connected", "connected")).toBe("connected");
    expect(visibleFlash("connected", "connect")).toBeNull();
    expect(visibleFlash("no_property", "pick_property")).toBe("no_property");
    expect(visibleFlash("no_property", "connect")).toBeNull();
    expect(visibleFlash("error", "connect")).toBe("error");
    render(<GscCard {...base} flash="connected" gsc={{ state: "connect", property: null, googleEmail: null }} />);
    expect(screen.queryByText("Search Console is connected.")).toBeNull();
  });

  it("no_property flash in the picker asks to choose, not reconnect", () => {
    render(<GscCard {...base} flash="no_property" gsc={{ state: "pick_property", property: null, googleEmail: null }} properties={["sc-domain:example.com"]} />);
    expect(screen.getByRole("status")).toHaveTextContent("Choose which Search Console property belongs to this site.");
  });

  it("picker lists properties matching the domain first", () => {
    const list = ["https://other.com/", "https://blog.example.com/", "sc-domain:other.org", "sc-domain:example.com", "https://example.com/", "https://notexample.com/"];
    expect(sortProperties("example.com", list)).toEqual([
      "sc-domain:example.com", "https://blog.example.com/", "https://example.com/", "https://other.com/", "sc-domain:other.org", "https://notexample.com/",
    ]);
    render(<GscCard {...base} gsc={{ state: "pick_property", property: null, googleEmail: null }} properties={list} />);
    expect(within(screen.getByRole("combobox")).getAllByRole("option")[0]).toHaveTextContent("sc-domain:example.com");
  });
});
