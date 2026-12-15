import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Benefits } from "@/components/home/benefits";
import { Faq } from "@/components/home/faq";
import { HowItWorks } from "@/components/home/how-it-works";

describe("homepage humanize copy", () => {
  it("how-it-works shows the Sounds like you chip and the edit sentence", () => {
    render(<HowItWorks />);
    expect(screen.getByText("Sounds like you")).toBeTruthy();
    expect(screen.getByText(/then edits out the tells of AI writing\./)).toBeTruthy();
  });

  it("benefits mention the edit pass", () => {
    render(<Benefits testimonials={[]} />);
    const sentence = "Then every draft gets an editing pass to remove the tells of AI writing, so it reads like you wrote it.";
    const p = screen.getByText(/gets an editing pass to remove the tells/);
    expect(p.textContent).toContain(sentence);
    expect(p.textContent).not.toContain("is edited");
  });

  it("FAQ answer mentions the edit pass", () => {
    render(<Faq />);
    const sentence = "Each draft also gets an editing pass to remove AI writing tells before you see it.";
    const p = screen.getByText(/also gets an editing pass to remove AI writing tells/);
    expect(p.textContent).toContain(sentence);
    expect(p.textContent).not.toContain("is also edited");
  });
});
