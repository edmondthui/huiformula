import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { LatestAuditCard } from "@/components/site/latest-audit";

describe("LatestAuditCard", () => {
  it("shows the latest audit score and links to its report", () => {
    render(<LatestAuditCard siteId="s1" audit={{ runId: "run1", score: 98, partial: true, at: "2026-12-13T10:00:00.000Z" }} />);
    expect(screen.getByRole("heading", { name: "Audit report" })).toBeTruthy();
    expect(screen.getByText("98")).toBeTruthy();
    expect(screen.getByText("/ 100 (partial)")).toBeTruthy();
    expect(screen.getByRole("link", { name: "View report" }).getAttribute("href")).toBe("/sites/s1/audits/run1");
  });

  it("says No score (never 0) for an unscored audit", () => {
    render(<LatestAuditCard siteId="s1" audit={{ runId: "run2", score: null, partial: false, at: "2026-12-13T10:00:00.000Z" }} />);
    expect(screen.getByText("No score")).toBeTruthy();
    expect(screen.queryByText("0")).toBeNull();
    expect(screen.getByRole("link", { name: "View report" }).getAttribute("href")).toBe("/sites/s1/audits/run2");
  });

  it("renders nothing when the site has no audit", () => {
    const { container } = render(<LatestAuditCard siteId="s1" audit={null} />);
    expect(container.innerHTML).toBe("");
  });
});
