import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Benefits } from "@/components/home/benefits";
import { Faq } from "@/components/home/faq";
import { HowItWorks } from "@/components/home/how-it-works";

describe("homepage humanize copy", () => {
  it("how-it-works shows the Sounds like you chip and the edit sentence", () => {
    render(<HowItWorks />);
    expect(screen.getByText("Sounds like you")).toBeTruthy();
    expect(screen.getByText(/A last edit pass rewrites anything that sounds like AI\./)).toBeTruthy();
  });

  it("benefits mention the edit pass", () => {
    render(<Benefits testimonials={[]} />);
    const sentence = "Each draft then gets an edit pass that rewrites phrases that sound like AI, so it reads like you.";
    const p = screen.getByText(/edit pass that rewrites phrases/);
    expect(p.textContent).toContain(sentence);
    expect(p.textContent).not.toContain("is edited");
  });

  it("FAQ answer mentions the edit pass", () => {
    render(<Faq />);
    const sentence = "Before you see a draft, HUI also checks it for phrases that sound like AI and rewrites them.";
    const p = screen.getByText(/checks it for phrases that sound like AI/);
    expect(p.textContent).toContain(sentence);
    expect(p.textContent).not.toContain("is also edited");
  });
});
