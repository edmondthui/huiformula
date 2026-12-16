import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ArticleView } from "@/lib/dashboard/article";

const actions = vi.hoisted(() => ({
  saveEdits: vi.fn(async () => {}),
  reject: vi.fn(async () => {}),
  retry: vi.fn(async () => {}),
  rewrite: vi.fn(async () => {}),
  approve: vi.fn(async () => {}),
  unpublish: vi.fn(async () => {}),
  retryMeta: vi.fn(async () => {}),
  markPublished: vi.fn(async () => {}),
  markUnpublished: vi.fn(async () => {}),
}));
vi.mock("@/app/(app)/sites/[siteId]/articles/[articleId]/actions", () => actions);

import { Suspense, use } from "react";
import { CategoryFallback, CategorySelect } from "@/components/site/article-category-picker";
import { ArticleReview, QueuedReject } from "@/components/site/article-review";
import { ARTICLE_RUN_COPY } from "@/lib/articles/copy";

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
    onWordPress: false,
    categoryId: null,
    platform: "wordpress",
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

  it("ready on WordPress offers Approve", async () => {
    show();
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(actions.approve).toHaveBeenCalledWith("s1", "a1", expect.anything()));
    expect(screen.queryByRole("button", { name: "Mark as published" })).toBeNull();
  });

  it("a publish that went back to ready shows why", () => {
    show({ error: "WordPress didn't let that user do this." });
    expect(screen.getByRole("alert").textContent).toContain("WordPress didn't let that user do this.");
    expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
  });

  it("a Rewrite that failed shows its note on the ready article and keeps Approve and Rewrite", () => {
    show({ error: ARTICLE_RUN_COPY.budget_hit });
    expect(screen.getByRole("alert").textContent).toContain(ARTICLE_RUN_COPY.budget_hit);
    expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Rewrite" })).toBeTruthy();
    expect(screen.getByText("Use cold water.")).toBeTruthy();
  });

  it("Download clicks a link in the document and revokes its URL only afterwards", () => {
    vi.useFakeTimers();
    try {
      const createObjectURL = vi.fn(() => "blob:article");
      const revokeObjectURL = vi.fn();
      Object.assign(URL, { createObjectURL, revokeObjectURL });
      const order: string[] = [];
      const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
        order.push(`click:${this.isConnected}:${this.download}`);
      });
      revokeObjectURL.mockImplementation(() => order.push("revoke"));
      show({ platform: "manual" });
      fireEvent.click(screen.getByRole("button", { name: "Download" }));
      expect(order).toEqual(["click:true:clean-a-plush.html"]);
      expect(document.querySelector('a[href="blob:article"]')).toBeNull();
      vi.runAllTimers();
      expect(order).toEqual(["click:true:clean-a-plush.html", "revoke"]);
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:article");
      click.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it("publishing offers no actions", () => {
    show({ status: "publishing" });
    for (const name of ["Approve", "Unpublish", "Save changes", "Rewrite", "Write again later"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
  });

  it("shows Unpublish only when published on WordPress", async () => {
    const { unmount } = show({ status: "published", onWordPress: true, wpPostUrl: "https://example.com/clean-a-plush/" });
    fireEvent.click(screen.getByRole("button", { name: "Unpublish" }));
    await waitFor(() => expect(actions.unpublish).toHaveBeenCalledWith("s1", "a1", expect.anything()));
    expect(screen.queryByRole("button", { name: "Retry meta" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Mark as unpublished" })).toBeNull();
    unmount();
    show({ status: "published", platform: "manual" });
    expect(screen.queryByRole("button", { name: "Unpublish" })).toBeNull();
    expect(screen.getByRole("button", { name: "Mark as unpublished" })).toBeTruthy();
  });

  it("a partial publish shows the note and Retry meta", async () => {
    show({ status: "published", onWordPress: true, wpPostUrl: "https://example.com/p/", publishNote: "Published, but HUI couldn't set the meta description." });
    expect(screen.getByText("Published, but HUI couldn't set the meta description.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry meta" }));
    await waitFor(() => expect(actions.retryMeta).toHaveBeenCalledWith("s1", "a1", expect.anything()));
  });

  it("manual sites get Copy HTML and Mark as published", async () => {
    show({ platform: "manual" });
    expect(screen.getByRole("button", { name: "Copy HTML" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Mark as published" }));
    await waitFor(() => expect(actions.markPublished).toHaveBeenCalledWith("s1", "a1", expect.anything()));
  });

  it("never renders a post link that isn't http(s)", () => {
    show({ status: "published", onWordPress: true, wpPostUrl: "javascript:alert(1)" });
    expect(screen.queryByRole("link", { name: /View the post/ })).toBeNull();
  });

  it("Edit has a category picker when WordPress's categories are known", () => {
    const categories = [{ id: 1, name: "Uncategorized" }, { id: 4, name: "Care" }];
    render(<ArticleReview siteId="s1" view={view({ categoryId: 4 })} categoryPicker={<CategorySelect categories={categories} categoryId={4} />} />);
    const picker = screen.getByRole("combobox", { name: "Category" }) as HTMLSelectElement;
    expect(picker.value).toBe("4");
    expect(picker.form).toBe(screen.getByRole("button", { name: "Save changes" }).closest("form"));
    expect([...picker.options].map((o) => [o.value, o.text])).toEqual([
      ["", "WordPress's default category"],
      ["1", "Uncategorized"],
      ["4", "Care"],
    ]);
  });

  it("a Shopify site shows the Blog picker and Approve", async () => {
    const blogs = [{ id: 98765432101, name: "News" }, { id: 109876543210, name: "Plush care" }];
    render(<ArticleReview siteId="s1" view={view({ platform: "shopify", categoryId: 109876543210 })} categoryPicker={<CategorySelect platform="shopify" categories={blogs} categoryId={109876543210} />} />);
    const picker = screen.getByRole("combobox", { name: "Blog" }) as HTMLSelectElement;
    expect(picker.value).toBe("109876543210");
    expect([...picker.options].map((o) => [o.value, o.text])).toEqual([
      ["", "Your store's first blog"],
      ["98765432101", "News"],
      ["109876543210", "Plush care"],
    ]);
    expect(screen.queryByRole("combobox", { name: "Category" })).toBeNull();
    expect(screen.queryByText(/WordPress/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(actions.approve).toHaveBeenCalledWith("s1", "a1", expect.anything()));
  });

  it("Unpublish on a Shopify site says it hides the post", () => {
    show({ status: "published", platform: "shopify", onWordPress: true, wpPostUrl: "https://shop.example/blogs/news/clean-a-plush" });
    expect(screen.getByRole("button", { name: "Unpublish" })).toBeTruthy();
    expect(screen.getByText("Hides the post in Shopify. HUI never deletes it; you can delete it there.")).toBeTruthy();
    expect(screen.queryByText(/WordPress/)).toBeNull();
  });

  it("renders the review while the categories are still loading, keeping the chosen category", () => {
    const never = new Promise<never>(() => {});
    function Pending(): null {
      use(never);
      return null;
    }
    const { container } = render(
      <ArticleReview
        siteId="s1"
        view={view({ categoryId: 4 })}
        categoryPicker={
          <Suspense fallback={<CategoryFallback categoryId={4} />}>
            <Pending />
          </Suspense>
        }
      />,
    );
    expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save changes" })).toBeTruthy();
    expect(screen.queryByRole("combobox", { name: "Category" })).toBeNull();
    const hidden = container.querySelector('input[type="hidden"][name="categoryId"]') as HTMLInputElement;
    expect(hidden.value).toBe("4");
  });

  it("without a picker, Edit keeps the chosen category in a hidden field", () => {
    const { container } = show({ categoryId: 4 });
    expect(screen.queryByRole("combobox", { name: "Category" })).toBeNull();
    expect((container.querySelector('input[name="categoryId"]') as HTMLInputElement).value).toBe("4");
  });
});

describe("QueuedReject", () => {
  it("offers both Reject choices for a queued article", async () => {
    render(<QueuedReject siteId="s1" articleId="a1" />);
    fireEvent.click(screen.getByRole("button", { name: "Write again later" }));
    await waitFor(() => expect(actions.reject).toHaveBeenCalledWith("s1", "a1", "write_again_later", expect.anything()));
    expect(screen.getByRole("button", { name: "Reject topic too" })).toBeTruthy();
  });
});
