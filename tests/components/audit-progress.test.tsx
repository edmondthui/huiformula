import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AuditProgress } from "@/components/audit-progress";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const props = { runId: "r1", domain: "example.com", siteUrl: "https://example.com/", initialError: "HUI could not complete this audit." } as const;

describe("AuditProgress failed state", () => {
  it("free run: truthful copy with a link to request a new free audit for this site", () => {
    render(<AuditProgress {...props} mode="free" initialStatus="failed" />);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("HUI could not complete this audit.");
    expect(alert).not.toHaveTextContent(/dashboard/i);
    const link = within(alert).getByRole("link", { name: /request a new free audit for this site/i });
    expect(link).toHaveAttribute("href", "/?url=https%3A%2F%2Fexample.com%2F");
  });

  it("paid run: no free-audit offer", () => {
    render(<AuditProgress {...props} mode="paid" initialStatus="failed" />);
    expect(within(screen.getByRole("alert")).queryByRole("link", { name: /free audit/i })).toBeNull();
  });
});
