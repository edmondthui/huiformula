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
  it("ships no testimonials until a real customer agrees to one", () => {
    expect(testimonials).toEqual([]);
  });

  it("every shipped case study links its write-up, and the founder's store says so", () => {
    for (const c of caseStudies) expect(c.link).toMatch(/^\/case-studies\//);
    const own = caseStudies.find((c) => c.customer === "Snack Plushies");
    expect(own?.disclosure).toMatch(/owned by HUI's founder/);
    const site = caseStudies.find((c) => c.customer === "MyStateLLC");
    expect(site?.disclosure).toMatch(/owned by HUI's founder/);
  });

  it("shows a case study's disclosure beside its story", () => {
    render(<CaseStudies />);
    expect(screen.getAllByText(/owned by HUI's founder/)).toHaveLength(2);
    expect(screen.getByRole("link", { name: "Read the full MyStateLLC story" })).toHaveAttribute("href", "/case-studies/mystatellc");
    expect(screen.getByRole("link", { name: "Read the full Snack Plushies story" })).toHaveAttribute("href", "/case-studies/snack-plushies");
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
      category: "Shopify store",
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

describe("case study proof line", () => {
  it("shows the headline, disclosure and link from proof.ts", async () => {
    const { CaseStudyProof } = await import("@/components/case-study-proof");
    render(<CaseStudyProof />);
    expect(screen.getByText(/went from 59 to 668 clicks/)).toBeInTheDocument();
    expect(screen.getByText(/Our founder's own store/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Read the case study" })).toHaveAttribute("href", "/case-studies/snack-plushies");
  });

  it("renders nothing without a case study", async () => {
    const { CaseStudyProof } = await import("@/components/case-study-proof");
    const { container } = render(<CaseStudyProof items={[]} />);
    expect(container).toBeEmptyDOMElement();
  });
});
