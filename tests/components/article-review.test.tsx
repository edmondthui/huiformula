import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ArticleView } from "@/lib/dashboard/article";

const actions = vi.hoisted(() => ({
  saveEdits: vi.fn(async () => {}),
  reject: vi.fn(async () => {}),
  retry: vi.fn(async () => {}),
  rewrite: vi.fn(async () => {}),
}));
vi.mock("@/app/(app)/sites/[siteId]/articles/[articleId]/actions", () => actions);

import { ArticleReview } from "@/components/site/article-review";

function view(over: Partial<ArticleView> = {}): ArticleView {
  return {
    id: "a1",
    status: "ready",
    topic: { title: "How to clean a plush", intent: "informational" },
    messages: [],
    readyToWrite: false,
    needsReply: false,
    voiceBuilt: true,
    progress: null,
    title: "How to clean a plush toy",
    metaDescription: "Hand-wash, air-dry, and fluff.",
    slug: "clean-a-plush",
    html: "<h2>Wash it</h2><p>Use cold water.</p>",
    brief: { angle: "From a repair shop", summaryPoint: "Cold water", outline: [{ heading: "Wash it", level: 2, notes: "" }], useFromOwner: [], internalLinks: [] },
    checklist: [
      { item: "Answer-first summary", pass: true, note: "" },
      { item: "No invented statistics", pass: false, note: "Removed one number." },
    ],
    error: null,
    publishNote: null,
    wpPostUrl: null,
    platform: "wordpress",
    categories: null,
    ...over,
  };
}
const show = (over: Partial<ArticleView> = {}) => render(<ArticleReview siteId="s1" view={view(over)} />);

beforeEach(() => {
  for (const f of Object.values(actions)) f.mockClear();
});

describe("ArticleReview", () => {
  it("shows the preview, title, meta, slug and the checklist", () => {
    show();
    expect(screen.getByRole("heading", { name: "Wash it" })).toBeTruthy();
    expect(screen.getByText("Use cold water.")).toBeTruthy();
    expect(screen.getAllByText("How to clean a plush toy").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Hand-wash, air-dry, and fluff.").length).toBeGreaterThan(0);
    expect(screen.getAllByText("clean-a-plush").length).toBeGreaterThan(0);
    const list = screen.getByRole("list", { name: "Self-review checklist" });
    expect(within(list).getByText("Answer-first summary")).toBeTruthy();
    expect(within(list).getByText("Removed one number.")).toBeTruthy();
  });

  it("ready offers Edit, Rewrite and Reject with both choices", async () => {
    show();
    expect(screen.getByRole("button", { name: "Save changes" })).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "Title" }) as HTMLInputElement).value).toBe("How to clean a plush toy");
    expect((screen.getByRole("textbox", { name: "Body (HTML)" }) as HTMLTextAreaElement).value).toBe("<h2>Wash it</h2><p>Use cold water.</p>");
    fireEvent.click(screen.getByRole("button", { name: "Write again later" }));
    await waitFor(() => expect(actions.reject).toHaveBeenCalledWith("s1", "a1", "write_again_later", expect.anything()));
    fireEvent.click(screen.getByRole("button", { name: "Reject topic too" }));
    await waitFor(() => expect(actions.reject).toHaveBeenCalledWith("s1", "a1", "reject_topic", expect.anything()));
    fireEvent.click(screen.getByRole("button", { name: "Rewrite" }));
    await waitFor(() => expect(actions.rewrite).toHaveBeenCalledWith("s1", "a1", expect.anything()));
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("failed shows the error and Try again, no editing", async () => {
    show({ status: "failed", error: "HUI couldn't finish this article. Nothing was published. Try again.", html: null, title: null, checklist: null });
    expect(screen.getByRole("alert").textContent).toContain("HUI couldn't finish this article.");
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Rewrite" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(actions.retry).toHaveBeenCalledWith("s1", "a1", expect.anything()));
    expect(screen.getByRole("button", { name: "Write again later" })).toBeTruthy();
  });

  it("manual sites get Copy HTML and Download; WordPress sites don't", () => {
    const { unmount } = show({ platform: "manual" });
    expect(screen.getByRole("button", { name: "Copy HTML" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Download" })).toBeTruthy();
    unmount();
    show({ platform: "wordpress" });
    expect(screen.queryByRole("button", { name: "Copy HTML" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Download" })).toBeNull();
  });

  it("Copy HTML puts the article body on the clipboard", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    show({ platform: "manual" });
    fireEvent.click(screen.getByRole("button", { name: "Copy HTML" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("<h2>Wash it</h2><p>Use cold water.</p>"));
    expect(await screen.findByText("Copied")).toBeTruthy();
  });

  it("published on WordPress links to the post and offers no editing", () => {
    show({ status: "published", wpPostUrl: "https://example.com/clean-a-plush/" });
    expect(screen.getByRole("link", { name: /View the post/ })).toHaveAttribute("href", "https://example.com/clean-a-plush/");
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Write again later" })).toBeNull();
  });
});
