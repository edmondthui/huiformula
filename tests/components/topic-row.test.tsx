import { renderToString } from "react-dom/server";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TopicRowData } from "@/lib/dashboard/topics";
import { INTENT_HINTS } from "@/lib/topics/types";
import { IMPROVE_NOT_YET_COPY } from "@/lib/articles/copy";

const actions = vi.hoisted(() => ({
  acceptTopic: vi.fn(async () => {}),
  rejectTopic: vi.fn(async () => {}),
  restoreTopic: vi.fn(async () => {}),
  changeIntent: vi.fn(async () => {}),
  changeIntentForm: vi.fn(async () => {}),
  addTopic: vi.fn(async () => {}),
  suggestMore: vi.fn(async () => {}),
  writeArticleAction: vi.fn(async () => {}),
}));
vi.mock("@/app/(app)/sites/[siteId]/articles/actions", () => actions);
const articleActions = vi.hoisted(() => ({ discard: vi.fn(async () => {}) }));
vi.mock("@/app/(app)/sites/[siteId]/articles/[articleId]/actions", () => articleActions);

import { TopicRow } from "@/components/site/topic-row";

function topic(over: Partial<TopicRowData> = {}): TopicRowData {
  return {
    id: "t1", title: "How long does cold brew last?", targetQuery: "cold brew shelf life", intent: "informational",
    reason: "Your site has no page on storage.", source: "ai", status: "suggested", article: null,
    kind: "new", targetUrl: null, supportsUrl: null, position: null,
    ...over,
  };
}
const show = (over: Partial<TopicRowData> = {}) => render(<ul><TopicRow siteId="s1" topic={topic(over)} filters={{ intent: "commercial" }} /></ul>);
const T = "How long does cold brew last?";
const button = (verb: string) => screen.queryByRole("button", { name: `${verb} "${T}"` });
const intentSelect = () => screen.getByRole("combobox", { name: `Intent for "${T}"` }) as HTMLSelectElement;

beforeEach(() => {
  for (const f of Object.values(actions)) f.mockClear();
});

describe("TopicRow kind and page", () => {
  it("shows an improve topic's kind, linked target path and position", () => {
    show({ kind: "improve", targetUrl: "https://shop.example/blog/cold-brew", position: 14.4 });
    expect(screen.getByText("Improve page").className).toContain("text-sky-300");
    const link = screen.getByRole("link", { name: "/blog/cold-brew" });
    expect(link.getAttribute("href")).toBe("https://shop.example/blog/cold-brew");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(screen.getByText(/Improves/)).toBeTruthy();
    expect(screen.getByText(/ranks #14/)).toBeTruthy();
  });

  it("an improve topic without a known position omits the ranks text", () => {
    show({ kind: "improve", targetUrl: "https://shop.example/a" });
    expect(screen.queryByText(/ranks #/)).toBeNull();
    expect(screen.queryByText("New article")).toBeNull();
  });

  it("a plain new topic shows the New article badge and no page line", () => {
    show();
    expect(screen.getByText("New article").className).toContain("text-fog-300");
    expect(screen.queryByText(/Improves|Supports/)).toBeNull();
  });

  it("does not link a non-http target URL", () => {
    show({ kind: "improve", targetUrl: "javascript:alert(1)" });
    expect(screen.getByText(/Improves/)).toBeTruthy();
    expect(screen.queryByRole("link", { name: /alert/ })).toBeNull();
    expect(document.querySelector("a[href^='javascript']")).toBeNull();
  });

  it("shows what a supporting topic supports", () => {
    show({ supportsUrl: "https://shop.example/products/kit" });
    expect(screen.getByText("New article")).toBeTruthy();
    expect(screen.getByText(/Supports/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "/products/kit" })).toBeTruthy();
  });

  it("an accepted improve topic has no Write article button and shows the not-yet copy", () => {
    show({ kind: "improve", targetUrl: "https://shop.example/a", status: "accepted" });
    expect(button("Write article for")).toBeNull();
    expect(screen.getByText(IMPROVE_NOT_YET_COPY)).toBeTruthy();
  });
});

describe("TopicRow", () => {
  it("shows the title, target query in quotes and reason", () => {
    show();
    expect(screen.getByText("How long does cold brew last?")).toBeTruthy();
    expect(screen.getByText("“cold brew shelf life”")).toBeTruthy();
    expect(screen.getByText("Your site has no page on storage.")).toBeTruthy();
  });

  it("shows the intent label and a select with all four intents", () => {
    show({ intent: "commercial" });
    const select = intentSelect();
    expect(select.value).toBe("commercial");
    const options = within(select).getAllByRole("option") as HTMLOptionElement[];
    expect(options.map((o) => o.textContent)).toEqual(["Informational", "Navigational", "Commercial", "Transactional"]);
    expect(options.map((o) => o.value)).toEqual(["informational", "navigational", "commercial", "transactional"]);
    expect(options[2].title).toBe(INTENT_HINTS.commercial);
    // The current intent's hint: hover title and text for screen readers.
    expect(select.title).toBe(INTENT_HINTS.commercial);
    expect(screen.getByText(INTENT_HINTS.commercial)).toBeTruthy();
  });

  it("colors the select by intent, overriding the default select look", () => {
    show({ intent: "commercial" });
    const cls = intentSelect().className.split(/\s+/);
    expect(cls).toEqual(expect.arrayContaining(["border-amber-400/25", "bg-amber-400/10", "text-amber-300", "h-7", "rounded-full", "text-xs"]));
    for (const lost of ["h-9", "bg-ink-950", "border-ink-600", "text-fog-100", "rounded-lg", "text-sm"]) expect(cls).not.toContain(lost);
  });

  it("changing the select does not save; Save appears and submits the new intent as form data bound to the filters", async () => {
    show();
    expect(button("Save intent for")).toBeNull();
    fireEvent.change(intentSelect(), { target: { value: "transactional" } });
    expect(actions.changeIntentForm).not.toHaveBeenCalled();
    expect(intentSelect().value).toBe("transactional");
    expect(intentSelect().title).toBe(INTENT_HINTS.transactional);
    const save = button("Save intent for")!;
    expect(save.textContent).toBe("Save");
    fireEvent.click(save);
    await waitFor(() => expect(actions.changeIntentForm).toHaveBeenCalledTimes(1));
    const [siteId, topicId, filters, fd] = actions.changeIntentForm.mock.calls[0] as unknown as [string, string, unknown, FormData];
    expect([siteId, topicId, filters]).toEqual(["s1", "t1", { intent: "commercial" }]);
    expect(fd.get("intent")).toBe("transactional");
  });

  it("server-renders a real form with a named select and a Save submit button (works without JavaScript)", () => {
    const html = renderToString(<ul><TopicRow siteId="s1" topic={topic()} filters={{}} /></ul>);
    const doc = new DOMParser().parseFromString(html, "text/html");
    const select = doc.querySelector('select[name="intent"]')!;
    expect(select).toBeTruthy();
    const form = select.closest("form")!;
    expect(form).toBeTruthy();
    const save = form.querySelector('button[type="submit"]')!;
    expect(save.textContent).toBe("Save");
    expect(save.getAttribute("aria-label")).toBe(`Save intent for "${T}"`);
    expect(doc.querySelector(`label[for="${select.id}"]`)?.textContent).toBe(`Intent for "${T}"`);
  });

  it("Save hides again when the select goes back to the stored intent", () => {
    show();
    fireEvent.change(intentSelect(), { target: { value: "commercial" } });
    expect(button("Save intent for")).toBeTruthy();
    fireEvent.change(intentSelect(), { target: { value: "informational" } });
    expect(button("Save intent for")).toBeNull();
  });

  it("buttons keep their short visible text", () => {
    show();
    expect(button("Accept")!.textContent).toBe("Accept");
    expect(button("Reject")!.textContent).toBe("Reject");
  });

  it("shows Accept and Reject for a suggested topic, Restore for a rejected one", async () => {
    const { unmount } = show();
    expect(button("Accept")).toBeTruthy();
    expect(button("Reject")).toBeTruthy();
    expect(button("Restore")).toBeNull();
    fireEvent.click(button("Accept")!);
    await waitFor(() => expect(actions.acceptTopic).toHaveBeenCalledWith("s1", "t1", { intent: "commercial" }, expect.anything()));
    unmount();

    show({ status: "rejected" });
    expect(button("Restore")).toBeTruthy();
    expect(button("Accept")).toBeNull();
    expect(button("Reject")).toBeNull();
    fireEvent.click(button("Restore")!);
    await waitFor(() => expect(actions.restoreTopic).toHaveBeenCalledWith("s1", "t1", { intent: "commercial" }, expect.anything()));
  });

  it("an accepted topic can only be rejected", () => {
    show({ status: "accepted" });
    expect(button("Reject")).toBeTruthy();
    expect(button("Accept")).toBeNull();
    expect(button("Restore")).toBeNull();
    expect(screen.getByText("Accepted")).toBeTruthy();
  });

  it("an accepted topic without an article offers Write article", async () => {
    show({ status: "accepted" });
    fireEvent.click(button("Write article for")!);
    await waitFor(() => expect(actions.writeArticleAction).toHaveBeenCalledWith("s1", "t1", { intent: "commercial" }, expect.anything()));
  });

  it("a topic with an article shows its status and Open instead of Write article and Reject", () => {
    show({ status: "accepted", article: { id: "a1", status: "ready" } });
    expect(screen.getByText("Ready for review")).toBeTruthy();
    expect(screen.getByRole("link", { name: `Open the article for "${T}"` })).toHaveAttribute("href", "/sites/s1/articles/a1");
    expect(button("Write article for")).toBeNull();
    expect(button("Reject")).toBeNull();
  });

  it("an interview in progress can be discarded from the row, after a confirm", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    show({ status: "accepted", article: { id: "a1", status: "interviewing" } });
    const discard = screen.getByRole("button", { name: `Discard the interview for "${T}"` });
    fireEvent.click(discard);
    expect(confirm).toHaveBeenCalledWith("Discard this interview? Your answers here are deleted.");
    await new Promise((r) => setTimeout(r, 20));
    expect(articleActions.discard).not.toHaveBeenCalled();
    fireEvent.click(discard);
    await waitFor(() => expect(articleActions.discard).toHaveBeenCalledWith("s1", "a1", expect.anything()));
    confirm.mockRestore();
  });

  it("only an interview in progress offers Discard", () => {
    show({ status: "accepted", article: { id: "a1", status: "ready" } });
    expect(screen.queryByRole("button", { name: `Discard the interview for "${T}"` })).toBeNull();
  });

  it("a manual topic without a reason says you added it", () => {
    show({ source: "manual", reason: "", status: "accepted" });
    expect(screen.getByText("Added by you")).toBeTruthy();
  });
});
