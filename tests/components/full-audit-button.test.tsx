import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { FullAuditState } from "@/lib/dashboard/full-audit";

vi.mock("@/app/(app)/sites/[siteId]/loop/audit-actions", () => ({ runFullAudit: vi.fn(async () => {}) }));
vi.mock("@/app/(app)/sites/[siteId]/queue/actions", () => ({ proposeNow: vi.fn(async () => {}) }));

import { FullAuditButton } from "@/components/site/full-audit-button";

const base: FullAuditState = { hasKey: true, houseKey: false, inProgress: null, tokens: 40_000, costUsd: 0.2, overCap: false };
const show = (over: Partial<FullAuditState> = {}) => render(<FullAuditButton siteId="s1" state={{ ...base, ...over }} />);

describe("FullAuditButton", () => {
  it("shows the estimate before Start", () => {
    show();
    expect(screen.queryByRole("button", { name: "Start" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Run a full audit" }));
    expect(screen.getByText(/About 40,000 tokens on your key \(estimated \$0\.20\)/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Start" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("button", { name: "Start" })).toBeNull();
  });

  it("unknown price: tokens and 'Cost estimate unavailable', never a made-up price", () => {
    show({ costUsd: null });
    fireEvent.click(screen.getByRole("button", { name: "Run a full audit" }));
    expect(screen.getByText(/About 40,000 tokens on your key\. Cost estimate unavailable\./)).toBeTruthy();
    expect(screen.queryByText(/\$/)).toBeNull();
  });

  it("on HUI's free key: no cost to the owner, no price", () => {
    show({ houseKey: true, costUsd: 0 });
    fireEvent.click(screen.getByRole("button", { name: "Run a full audit" }));
    expect(screen.getByText(/About 40,000 tokens on HUI's free AI model, at no cost to you\./)).toBeTruthy();
    expect(screen.queryByText(/\$/)).toBeNull();
  });

  it("over the limit on HUI's free key: says so and links to add a key", () => {
    show({ houseKey: true, overCap: true });
    expect(screen.getByText(/over this month's limit on HUI's free AI model\. Add your own AI key to keep going\./)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Add a key" })).toHaveAttribute("href", "/account/ai");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("no key: the exact copy and a link to add one, no button", () => {
    show({ hasKey: false });
    expect(screen.getByText(/Add your AI key to run a full audit\./)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Add a key" })).toHaveAttribute("href", "/account/ai");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("an audit in progress: link to it, no button", () => {
    show({ inProgress: { runId: "r1" } });
    expect(screen.getByRole("link", { name: "See progress" })).toHaveAttribute("href", "/sites/s1/audits/r1");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("over the monthly cap: says so, no button", () => {
    show({ overCap: true });
    expect(screen.getByText("A full audit would go over your monthly token limit.")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });
});
