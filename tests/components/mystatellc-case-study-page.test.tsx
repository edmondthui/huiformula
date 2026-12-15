import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import MyStateLlcCaseStudy from "@/app/case-studies/mystatellc/page";

describe("MyStateLLC case study page", () => {
  it("leads with the disclosure and the sourced numbers", () => {
    render(<MyStateLlcCaseStudy />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("69% more clicks");
    expect(screen.getByText(/Disclosure: MyStateLLC is owned by HUI's founder/)).toBeInTheDocument();
    expect(screen.getAllByText(/Google Search Console/).length).toBeGreaterThan(0);
  });

  it("links its CTA to the homepage audit form", () => {
    render(<MyStateLlcCaseStudy />);
    expect(screen.getByRole("link", { name: "Get my free SEO audit" })).toHaveAttribute("href", "/#audit");
  });
});
