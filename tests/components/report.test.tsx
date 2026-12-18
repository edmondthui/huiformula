import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ActionPlanItem } from "@/lib/audit/ai-steps";
import type { AuditReportView } from "@/lib/report/view";
import { QuickWins, quickWins } from "@/components/report/action-plan";
import { Metric } from "@/components/report/metric";
import { ReportView } from "@/components/report/report-view";
import { ScoreCard } from "@/components/report/score-card";
import { STOREFRONT_LOCKED_MESSAGE } from "@/lib/crawl/storefront-password";

function item(title: string, priority: ActionPlanItem["priority"], effort: ActionPlanItem["effort"]): ActionPlanItem {
  return { title, priority, effort, category: "technical", findingCodes: ["x"], why: "why", how: "how" };
}

const baseReport: AuditReportView = {
  runId: "r1",
  siteUrl: "https://example.com",
  domain: "example.com",
  score: 62,
  partial: true,
  mode: "free",
  noEvidence: null,
  categoryScores: { technical: 80, content: 55, onPage: 70, schema: null, performance: null, aiReadiness: 40, images: 90 },
  businessType: "SaaS",
  actionPlan: [],
  notMeasured: [
    { category: "performance", reason: "PageSpeed data unavailable" },
    { category: "schema", reason: "No structured data to assess" },
  ],
  findingGroups: [],
};

describe("Metric", () => {
  it('null renders "Not measured" not "0"', () => {
    const { container } = render(<Metric value={null} unit="/100" />);
    expect(screen.getByText("Not measured")).toBeInTheDocument();
    expect(container.textContent).not.toContain("0");
  });

  it("renders a real zero as 0", () => {
    render(<Metric value={0} />);
    expect(screen.getByText("0")).toBeInTheDocument();
  });
});

describe("ScoreCard", () => {
  it("shows Partial and lists notMeasured reasons", () => {
    render(<ScoreCard score={62} partial notMeasured={baseReport.notMeasured} />);
    expect(screen.getByText("Partial")).toBeInTheDocument();
    expect(screen.getByText(/PageSpeed data unavailable/)).toBeInTheDocument();
    expect(screen.getByText(/No structured data to assess/)).toBeInTheDocument();
  });

  it("shows Not measured instead of a score when there is none", () => {
    render(<ScoreCard score={null} partial notMeasured={[]} />);
    expect(screen.getAllByText("Not measured").length).toBeGreaterThan(0);
  });
});

describe("quick wins", () => {
  it("are low-effort items sorted critical→low, max 5", () => {
    const items = [
      item("low-2", "low", "low"),
      item("high-big", "critical", "high"),
      item("crit-a", "critical", "low"),
      item("med", "medium", "low"),
      item("high-a", "high", "low"),
      item("low-1", "low", "low"),
      item("high-b", "high", "low"),
    ];
    expect(quickWins(items).map((i) => i.title)).toEqual(["crit-a", "high-a", "high-b", "med", "low-2"]);

    render(<QuickWins items={items} />);
    const rendered = within(screen.getByRole("list", { name: "Quick wins" })).getAllByRole("listitem");
    expect(rendered).toHaveLength(5);
    expect(rendered[0]).toHaveTextContent("crit-a");
    expect(screen.queryByText("high-big")).not.toBeInTheDocument();
  });
});

describe("ReportView", () => {
  it("blocked report shows unblock instructions and a truthful re-request link", () => {
    render(
      <ReportView
        report={{
          ...baseReport,
          score: null,
          noEvidence: "blocked",
          notMeasured: [{ category: "technical", reason: "Crawl blocked by the site (bot protection or access denied)" }],
        }}
      />,
    );
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(/allow HUIbot/);
    expect(alert).not.toHaveTextContent(/dashboard/i);
    const link = within(alert).getByRole("link", { name: /request a new free audit for this site/i });
    expect(link).toHaveAttribute("href", "/?url=https%3A%2F%2Fexample.com");
    expect(screen.getAllByText(/HUIbot/).length).toBeGreaterThan(1);
  });

  it("robots.txt blocking HUIbot shows the robots notice, not 'no pages'", () => {
    render(<ReportView report={{ ...baseReport, score: null, noEvidence: "robots", notMeasured: [] }} />);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(/robots\.txt/);
    expect(alert).toHaveTextContent(/Disallow: \//);
    expect(within(alert).getByRole("link", { name: /request a new free audit/i })).toBeInTheDocument();
  });

  it("no page fetched shows a no-pages notice with the re-request link", () => {
    render(<ReportView report={{ ...baseReport, score: null, noEvidence: "no_pages", notMeasured: [] }} />);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(/could not load any page/i);
    expect(within(alert).getByRole("link", { name: /request a new free audit/i })).toBeInTheDocument();
  });

  it("a locked store's audit report shows the storefront notice, not an empty report", () => {
    const locked: AuditReportView = {
      ...baseReport,
      mode: "paid",
      score: null,
      noEvidence: "locked",
      actionPlan: [item("Fix the titles", "high", "low")],
      notMeasured: [{ category: "technical", reason: STOREFRONT_LOCKED_MESSAGE }],
    };
    const { unmount } = render(<ReportView report={locked} fixesHref="/sites/s1/queue" settingsHref="/sites/s1/settings" />);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(STOREFRONT_LOCKED_MESSAGE);
    expect(within(alert).getByRole("link", { name: "Enter the storefront password" }).getAttribute("href")).toBe("/sites/s1/settings");
    expect(alert).not.toHaveTextContent(/allow HUIbot|robots\.txt|firewall/i);
    expect(screen.queryByText("Fix the titles")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Findings by category" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Apply your action plan" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Review fixes" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Fix these automatically with HUI" })).toBeNull();
    unmount();
    // Without a Settings address for this viewer: the message, no link.
    render(<ReportView report={locked} />);
    expect(screen.getByRole("alert")).toHaveTextContent(STOREFRONT_LOCKED_MESSAGE);
    expect(within(screen.getByRole("alert")).queryByRole("link", { name: "Enter the storefront password" })).toBeNull();
  });

  it("a paid run's notice does not offer a free audit", () => {
    render(<ReportView report={{ ...baseReport, mode: "paid", score: null, noEvidence: "blocked", notMeasured: [] }} />);
    expect(within(screen.getByRole("alert")).queryByRole("link", { name: /free audit/i })).toBeNull();
  });

  it("a Shopify-route account's unpaid report links to the picker", () => {
    render(<ReportView report={baseReport} destination={{ route: "shopify", href: "/dashboard/billing/plan" }} />);
    expect(screen.getByRole("link", { name: "See plans" }).getAttribute("href")).toBe("/dashboard/billing/plan");
    expect(screen.queryByRole("link", { name: "See what is coming" })).toBeNull();
  });

  it("the public report still links to /pricing", () => {
    render(<ReportView report={baseReport} />);
    expect(screen.getByRole("heading", { name: "Fix these automatically with HUI" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "See what is coming" }).getAttribute("href")).toBe("/pricing");
  });

  it("sends a subscriber to the site's fixes to apply the action plan", () => {
    render(<ReportView report={baseReport} fixesHref="/sites/s1/queue" />);
    expect(screen.getByRole("heading", { name: "Apply your action plan" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Review fixes" }).getAttribute("href")).toBe("/sites/s1/queue");
    expect(screen.queryByRole("link", { name: "See what is coming" })).toBeNull();
  });

  it("marks a partly assessed category instead of Not measured", () => {
    render(
      <ReportView
        report={{
          ...baseReport,
          notMeasured: [{ category: "content", reason: "AI review failed: content quality not assessed", partial: true }],
        }}
      />,
    );
    expect(screen.getByText(/Partly assessed: AI review failed/)).toBeInTheDocument();
  });
});
