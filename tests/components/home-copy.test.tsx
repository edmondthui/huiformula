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
    expect(screen.getByText(/every draft is edited to remove the tells of AI writing, so it reads like you wrote it\./)).toBeTruthy();
  });

  it("FAQ answer mentions the edit pass", () => {
    render(<Faq />);
    expect(screen.getByText(/Each draft is also edited to remove AI writing tells before you see it\./)).toBeTruthy();
  });
});
