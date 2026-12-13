import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Benefits } from "@/components/home/benefits";
import { CaseStudies } from "@/components/home/case-studies";
import { caseStudies, testimonials, type CaseStudy, type Testimonial } from "@/content/proof";

const real: Testimonial = {
  quote: "Test quote.",
  name: "Test Person",
  role: "Owner",
  company: "Test Co",
  photoSrc: "/proof/test.jpg",
  logoSrc: "/proof/test-logo.svg",
  benefitId: "control",
};

describe("homepage proof", () => {
  it("ships with no customer proof (nothing fabricated)", () => {
    expect(testimonials).toEqual([]);
    expect(caseStudies).toEqual([]);
  });

  it("pairs every benefit with a product fact when there are no testimonials", () => {
    render(<Benefits testimonials={[]} />);
    expect(screen.getByText("You approve every change.")).toBeInTheDocument();
    expect(screen.queryByRole("figure")).toBeNull();
  });

  it("shows a testimonial with photo and logo beside its benefit", () => {
    render(<Benefits testimonials={[real]} />);
    expect(screen.getByText(/Test quote/)).toBeInTheDocument();
    expect(screen.getByAltText("Test Person")).toBeInTheDocument();
    expect(screen.getByAltText("Test Co logo")).toBeInTheDocument();
    expect(screen.queryByText("You approve every change.")).toBeNull();
    expect(screen.getByText("Your key, your provider's price.")).toBeInTheDocument();
  });

  it("hides the customer-story section when empty", () => {
    const { container } = render(<CaseStudies items={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("renders a case study with logo and photo", () => {
    const c: CaseStudy = {
      customer: "Test Co",
      logoSrc: "/proof/l.svg",
      photoSrc: "/proof/p.jpg",
      problem: "P",
      whatHuiDid: "W",
      result: "R",
      metric: { value: "1", label: "thing" },
    };
    render(<CaseStudies items={[c]} />);
    expect(screen.getByRole("heading", { name: "Test Co" })).toBeInTheDocument();
    expect(screen.getByAltText("Test Co logo")).toBeInTheDocument();
  });
});
