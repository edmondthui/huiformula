import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import SnackPlushiesCaseStudy from "@/app/case-studies/snack-plushies/page";

describe("Snack Plushies case study page", () => {
  it("leads with the disclosure and the sourced numbers", () => {
    render(<SnackPlushiesCaseStudy />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("59 to 668 clicks");
    expect(screen.getByText(/Disclosure: Snack Plushies is owned by HUI's founder/)).toBeInTheDocument();
    expect(screen.getAllByText(/Google Search Console/).length).toBeGreaterThan(0);
  });

  it("links its CTA to the homepage audit form", () => {
    render(<SnackPlushiesCaseStudy />);
    expect(screen.getByRole("link", { name: "Get my free SEO audit" })).toHaveAttribute("href", "/#audit");
  });
});
