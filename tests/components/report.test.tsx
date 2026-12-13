import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ActionPlanItem } from "@/lib/audit/ai-steps";
import type { AuditReportView } from "@/lib/report/view";
import { QuickWins, quickWins } from "@/components/report/action-plan";
import { Metric } from "@/components/report/metric";
import { ReportView } from "@/components/report/report-view";
import { ScoreCard } from "@/components/report/score-card";

function item(title: string, priority: ActionPlanItem["priority"], effort: ActionPlanItem["effort"]): ActionPlanItem {
  return { title, priority, effort, category: "technical", findingCodes: ["x"], why: "why", how: "how" };
}

const baseReport: AuditReportView = {
  runId: "r1",
  siteUrl: "https://example.com",
  domain: "example.com",
  score: 62,
  partial: true,
  blocked: false,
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
  it("blocked report shows unblock instructions", () => {
    render(
      <ReportView
        report={{
          ...baseReport,
          score: null,
          blocked: true,
          notMeasured: [{ category: "technical", reason: "Crawl blocked by the site (bot protection or access denied)" }],
        }}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent(/allow HUIbot/);
    expect(screen.getAllByText(/HUIbot/).length).toBeGreaterThan(1);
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
