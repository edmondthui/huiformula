import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import CaseStudiesIndex from "@/app/case-studies/page";
import { caseStudies } from "@/content/proof";

describe("case studies index", () => {
  it("links every published case study with its disclosure", () => {
    render(<CaseStudiesIndex />);
    for (const c of caseStudies.filter((x) => x.link)) {
      expect(screen.getByRole("link", { name: new RegExp(`Read the ${c.customer} story`) })).toHaveAttribute("href", c.link);
    }
    expect(screen.getAllByText(/owned by HUI's founder/).length).toBe(caseStudies.filter((c) => c.disclosure).length);
  });
});
