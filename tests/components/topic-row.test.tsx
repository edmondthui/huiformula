import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TopicRowData } from "@/lib/dashboard/topics";
import { INTENT_HINTS } from "@/lib/topics/types";

const actions = vi.hoisted(() => ({
  acceptTopic: vi.fn(async () => {}),
  rejectTopic: vi.fn(async () => {}),
  restoreTopic: vi.fn(async () => {}),
  changeIntent: vi.fn(async () => {}),
  addTopic: vi.fn(async () => {}),
  suggestMore: vi.fn(async () => {}),
}));
vi.mock("@/app/(app)/sites/[siteId]/articles/actions", () => actions);

import { TopicRow } from "@/components/site/topic-row";

function topic(over: Partial<TopicRowData> = {}): TopicRowData {
  return {
    id: "t1", title: "How long does cold brew last?", targetQuery: "cold brew shelf life", intent: "informational",
    reason: "Your site has no page on storage.", source: "ai", status: "suggested",
    ...over,
  };
}
const show = (over: Partial<TopicRowData> = {}) => render(<ul><TopicRow siteId="s1" topic={topic(over)} filters={{ intent: "commercial" }} /></ul>);
const button = (name: string) => screen.queryByRole("button", { name });

beforeEach(() => {
  for (const f of Object.values(actions)) f.mockClear();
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
    const select = screen.getByRole("combobox", { name: /Intent/ }) as HTMLSelectElement;
    expect(select.value).toBe("commercial");
    const options = within(select).getAllByRole("option") as HTMLOptionElement[];
    expect(options.map((o) => o.textContent)).toEqual(["Informational", "Navigational", "Commercial", "Transactional"]);
    expect(options.map((o) => o.value)).toEqual(["informational", "navigational", "commercial", "transactional"]);
    expect(options[2].title).toBe(INTENT_HINTS.commercial);
    // The current intent's hint: hover title and text for screen readers.
    expect(select.title).toBe(INTENT_HINTS.commercial);
    expect(screen.getByText(INTENT_HINTS.commercial)).toBeTruthy();
  });

  it("changing the select calls changeIntent with the filters", async () => {
    show();
    fireEvent.change(screen.getByRole("combobox", { name: /Intent/ }), { target: { value: "transactional" } });
    await waitFor(() => expect(actions.changeIntent).toHaveBeenCalledWith("s1", "t1", "transactional", { intent: "commercial" }));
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

  it("a manual topic without a reason says you added it", () => {
    show({ source: "manual", reason: "", status: "accepted" });
    expect(screen.getByText("Added by you")).toBeTruthy();
  });
});
