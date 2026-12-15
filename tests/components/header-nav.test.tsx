import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ usePathname: () => "/case-studies" }));

const { HeaderNav } = await import("@/components/header-nav");

describe("header CTA", () => {
  it("offers the free audit to visitors", () => {
    render(<HeaderNav authPill={<a href="/sign-in">Sign in</a>} authMenuItem={null} />);
    expect(screen.getByRole("link", { name: "Free SEO audit" })).toHaveAttribute("href", "/#audit");
    expect(screen.getByRole("link", { name: "Sign in" })).toBeInTheDocument();
  });

  it("sends a signed-in user to the dashboard instead", () => {
    render(<HeaderNav signedIn authPill={<a href="/dashboard">Dashboard pill</a>} authMenuItem={null} />);
    expect(screen.getByRole("link", { name: "Dashboard" })).toHaveAttribute("href", "/dashboard");
    expect(screen.queryByRole("link", { name: "Free SEO audit" })).toBeNull();
    expect(screen.queryByText("Dashboard pill")).toBeNull();
  });
});
