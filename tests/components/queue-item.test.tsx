import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { QueueItemView } from "@/lib/dashboard/queue";
import { SHOPIFY_PLAN_NEEDED_MESSAGE } from "@/lib/connectors/platform-copy";

const actions = vi.hoisted(() => ({
  approve: vi.fn(async () => {}),
  reject: vi.fn(async () => {}),
  markItemDone: vi.fn(async () => {}),
  refresh: vi.fn(async () => {}),
  undo: vi.fn(async () => {}),
  proposeNow: vi.fn(async () => {}),
}));
vi.mock("@/app/(app)/sites/[siteId]/queue/actions", () => actions);

import { estimateLine, ProposeButton } from "@/components/site/propose-button";
import { QueueItem } from "@/components/site/queue-item";

function item(over: Partial<QueueItemView> = {}): QueueItemView {
  return {
    id: "i1", type: "seo_title", typeLabel: "SEO title", status: "pending", statusLabel: "Waiting for you", mode: "wordpress", auto: false,
    pageUrl: "https://example.com/a/", reason: "This page has no title.",
    current: { kind: "none" }, proposed: { kind: "text", text: "Good title" }, diff: null, slugChange: null, note: null,
    rawProposed: "Good title", copyText: "Good title", seen: 1765670400000, editable: true, editLimit: 300, editHint: "Titles show in full in search results up to about 60 characters.",
    manualStep: null, doneNote: "HUI checks your live page on the next daily check.", markedDone: false, selfReported: false, canUndo: false, error: null, planNeeded: false,
    createdAt: "2026-12-14T00:00:00.000Z",
    ...over,
  };
}
const show = (over: Partial<QueueItemView> = {}) => render(<ul><QueueItem siteId="s1" item={item(over)} filters={{ status: "pending" }} /></ul>);
const button = (name: string) => screen.queryByRole("button", { name });

beforeEach(() => {
  for (const f of Object.values(actions)) f.mockClear();
});

describe("QueueItem", () => {
  it("pending WordPress item: page, reason, current vs proposed, Approve / Edit then approve / Reject", () => {
    show();
    expect(screen.getByText("SEO title")).toBeTruthy();
    expect(screen.getByText("Waiting for you")).toBeTruthy();
    expect(screen.getByText("https://example.com/a/")).toBeTruthy();
    expect(screen.getByText("This page has no title.")).toBeTruthy();
    expect(screen.getByText("Current")).toBeTruthy();
    expect(screen.getByText("Not set")).toBeTruthy();
    expect(screen.getByText("Good title")).toBeTruthy();
    expect(button("Approve")).toBeTruthy();
    expect(button("Edit then approve")).toBeTruthy();
    expect(button("Reject")).toBeTruthy();
    expect(button("Copy")).toBeNull();
    expect(button("Mark as done")).toBeNull();
    expect(screen.queryByText("Automatic")).toBeNull();
  });

  it("an unreadable current value says Could not read", () => {
    show({ current: { kind: "unreadable" } });
    expect(screen.getByText("Could not read")).toBeTruthy();
  });

  it("site-wide items say Whole site; automatic items are marked", () => {
    show({ pageUrl: null, auto: true, status: "applied", statusLabel: "Live" });
    expect(screen.getByText("Whole site")).toBeTruthy();
    expect(screen.getByText("Automatic")).toBeTruthy();
  });

  it("HTML is rendered (already sanitized on the server), not shown as markup", () => {
    const { container } = show({ type: "faq_section", proposed: { kind: "html", html: "<h2>FAQ</h2><p>Answer <strong>here</strong></p>" } });
    expect(container.querySelector("h2")?.textContent).toBe("FAQ");
    expect(container.querySelector("strong")?.textContent).toBe("here");
  });

  it("robots.txt shows a monospace line diff and the manual step", () => {
    const { container } = show({
      type: "robots_txt", typeLabel: "robots.txt", mode: "manual", pageUrl: null, manualStep: "Replace your robots.txt with this.",
      diff: [{ op: "same", text: "User-agent: *" }, { op: "remove", text: "Disallow: /" }, { op: "add", text: "Disallow:" }],
    });
    const pre = container.querySelector("pre");
    expect(pre?.className).toMatch(/font-mono/);
    expect(pre?.textContent).toContain("Removed: Disallow: /");
    expect(pre?.textContent).toContain("Added: Disallow:");
    expect(screen.getByText("Replace your robots.txt with this.")).toBeTruthy();
    expect(button("Copy")).toBeTruthy();
    expect(button("Mark as done")).toBeTruthy();
    expect(screen.getByText("HUI checks your live page on the next daily check.")).toBeTruthy();
  });

  it("URL change shows old → new and the redirect note", () => {
    show({ type: "slug_change", slugChange: { from: "https://example.com/123/", to: "https://example.com/good-coffee/" }, note: "Adds a redirect from the old address." });
    expect(screen.getByText("https://example.com/123/")).toBeTruthy();
    expect(screen.getByText("https://example.com/good-coffee/")).toBeTruthy();
    expect(screen.getByText("Adds a redirect from the old address.")).toBeTruthy();
  });

  it("noindex → index explains itself", () => {
    show({ type: "noindex", note: "Lets Google show this page.", editable: false });
    expect(screen.getByText("Lets Google show this page.")).toBeTruthy();
    expect(button("Edit then approve")).toBeNull();
  });

  it("approved WordPress items show Applying… and no buttons", () => {
    show({ status: "approved", statusLabel: "Approved" });
    expect(screen.getByRole("status").textContent).toBe("Applying…");
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });

  it("Live items show Undo; an error on an applied item is a note, not a failure", () => {
    show({ status: "applied", statusLabel: "Live", canUndo: true, error: "Saved, but your site still serves its own robots.txt." });
    expect(button("Undo")).toBeTruthy();
    expect(screen.getByText("Saved, but your site still serves its own robots.txt.")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(button("Reject")).toBeNull();
  });

  it("a store without a plan: the failed item shows the plan link beside Refresh", () => {
    const PLAN_URL = "https://admin.shopify.com/store/hui-dev-test/charges/hui-seo/pricing_plans";
    const failed = item({ mode: "shopify", status: "failed", statusLabel: "Failed", error: SHOPIFY_PLAN_NEEDED_MESSAGE, planNeeded: true });
    render(<ul><QueueItem siteId="s1" item={failed} filters={{}} planUrl={PLAN_URL} /></ul>);
    expect(screen.getByText(SHOPIFY_PLAN_NEEDED_MESSAGE)).toBeTruthy();
    expect(button("Refresh")).toBeTruthy();
    const link = screen.getByRole("link", { name: "Choose a plan in Shopify" });
    expect(link.getAttribute("href")).toBe(PLAN_URL);
    // Same tab: no target, so no rel either.
    expect(link.getAttribute("target")).toBeNull();
    expect(link.getAttribute("rel")).toBeNull();
  });

  it("any other failure shows no plan link", () => {
    const failed = item({ mode: "shopify", status: "failed", statusLabel: "Failed", error: "Shopify refused the change.", planNeeded: false });
    render(<ul><QueueItem siteId="s1" item={failed} filters={{}} planUrl="https://admin.shopify.com/store/x/charges/y/pricing_plans" /></ul>);
    expect(screen.queryByRole("link", { name: "Choose a plan in Shopify" })).toBeNull();
  });

  it("failed items show the reason as a failure, with Refresh", () => {
    show({ status: "failed", statusLabel: "Failed", error: "WordPress refused. Live on your site now: Old title" });
    expect(screen.getByRole("alert").textContent).toContain("Live on your site now: Old title");
    expect(button("Refresh")).toBeTruthy();
  });

  it("stale items explain and offer Refresh", () => {
    show({ status: "stale", statusLabel: "Changed on your site" });
    expect(screen.getByText("This changed on your site after HUI proposed it, so HUI didn't touch it.")).toBeTruthy();
    expect(button("Refresh")).toBeTruthy();
    expect(button("Approve")).toBeNull();
  });

  it("manual item: Copy writes the proposed value; marked-done items wait for the check", async () => {
    const writeText = vi.fn(async () => {});
    Object.assign(navigator, { clipboard: { writeText } });
    show({ mode: "manual", manualStep: "Set this as the page's SEO title in your SEO plugin or site builder." });
    fireEvent.click(button("Copy")!);
    expect(writeText).toHaveBeenCalledWith("Good title");
    const live = await screen.findByText("Copied");
    expect(live.getAttribute("aria-live")).toBe("polite");
  });

  it("Copy gives the marked text for a manual FAQ, not the bare value (I4)", () => {
    const writeText = vi.fn(async () => {});
    Object.assign(navigator, { clipboard: { writeText } });
    show({ type: "faq_section", mode: "manual", rawProposed: "<h3>Q</h3><p>A</p>", copyText: "<!-- hui:faq -->\n<h3>Q</h3><p>A</p>\n<!-- /hui:faq -->" });
    fireEvent.click(button("Copy")!);
    expect(writeText).toHaveBeenCalledWith("<!-- hui:faq -->\n<h3>Q</h3><p>A</p>\n<!-- /hui:faq -->");
  });

  it("Approve sends the item's seen stamp (C1)", async () => {
    show();
    fireEvent.click(button("Approve")!);
    await waitFor(() => expect(actions.approve).toHaveBeenCalled());
    expect(actions.approve.mock.calls[0].slice(0, 5)).toEqual(["s1", "i1", 1765670400000, undefined, { status: "pending" }]);
  });

  it("a self-reported manual change is not shown as confirmed Live", () => {
    show({ type: "excerpt", mode: "manual", status: "applied", statusLabel: "Marked as done", markedDone: true, selfReported: true });
    expect(screen.getByText("Marked as done by you. HUI can't check this on your live page.")).toBeTruthy();
    expect(screen.getByText("Marked as done")).toBeTruthy();
    expect(screen.queryByText("Live")).toBeNull();
  });

  it("diff lines are spans inside the pre", () => {
    const { container } = show({ type: "llms_txt", diff: [{ op: "add", text: "# Site" }] });
    expect(container.querySelector("pre div")).toBeNull();
    expect(container.querySelectorAll("pre > span")).toHaveLength(1);
  });

  it("an action button is disabled while its action runs", async () => {
    actions.reject.mockImplementationOnce(() => new Promise<void>(() => {}));
    show();
    fireEvent.click(button("Reject")!);
    await waitFor(() => expect((button("Reject") as HTMLButtonElement).disabled).toBe(true));
    expect(actions.reject).toHaveBeenCalled();
  });

  it("marked-done manual items say so", () => {
    show({ mode: "manual", status: "approved", statusLabel: "Approved", markedDone: true });
    expect(screen.getByText(/Marked as done\. HUI checks your live page on the next daily check\./)).toBeTruthy();
    expect(button("Mark as done")).toBeNull();
  });

  it("Edit then approve: a soft length hint, never a block, and the filters go along", () => {
    show();
    fireEvent.click(button("Edit then approve")!);
    const box = screen.getByLabelText("Your version") as HTMLTextAreaElement;
    expect(box.value).toBe("Good title");
    expect(box.maxLength).toBe(-1);
    expect(screen.getByText(/about 60 characters/)).toBeTruthy();
    fireEvent.change(box, { target: { value: "x".repeat(301) } });
    expect(screen.getByText(/longer than the 300 characters/)).toBeTruthy();
    const submit = button("Approve this version")! as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    expect(actions.approve).toHaveBeenCalledWith("s1", "i1", 1765670400000, "x".repeat(301), { status: "pending" });
  });
});

describe("ProposeButton", () => {
  const state = { hasSource: true, recent: false, hasKey: true, houseKey: false, tokens: 12345, costUsd: 0.4567 };

  it("confirms with the token estimate before starting", () => {
    render(<ProposeButton siteId="s1" state={state} />);
    fireEvent.click(screen.getByRole("button", { name: "Propose fixes now" }));
    expect(screen.getByText("About 12,345 tokens on your key (estimated $0.46)")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Start" })).toBeTruthy();
  });

  it("never invents a price", () => {
    expect(estimateLine({ tokens: 900, costUsd: null })).toBe("About 900 tokens on your key. Cost estimate unavailable.");
    expect(estimateLine({ tokens: 900, costUsd: 0.001 })).toBe("About 900 tokens on your key (estimated under $0.01)");
    expect(estimateLine({ tokens: 0, costUsd: 0 })).toBe("No AI work needed. HUI proposes only the fixes that need no AI.");
  });

  it("recent run or nothing to work from: no button", () => {
    const { rerender } = render(<ProposeButton siteId="s1" state={{ ...state, recent: true }} />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText(/less than an hour ago/)).toBeTruthy();
    rerender(<ProposeButton siteId="s1" state={{ ...state, hasSource: false }} />);
    expect(screen.getByText(/after your first daily check or audit/)).toBeTruthy();
  });
});
