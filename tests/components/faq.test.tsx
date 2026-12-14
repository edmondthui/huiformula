import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Faq } from "@/components/home/faq";

describe("home FAQ", () => {
  it("states the plan prices from the plan data", () => {
    const { container } = render(<Faq />);
    const text = container.textContent ?? "";
    expect(text).toContain(
      "Starter $49/mo (1 site), Pro $129/mo (5 sites) and Agency $279/mo (10 sites, then $19/site/mo). Annual is $490, $1,290 or $2,790 a year (2 months free).",
    );
  });
});
