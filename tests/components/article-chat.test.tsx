import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INTERVIEW_FAILED_COPY } from "@/lib/articles/copy";
import type { ArticleMessage } from "@/lib/dashboard/article";

const router = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
const actions = vi.hoisted(() => ({
  writeNow: vi.fn(async () => {}),
  discard: vi.fn(async () => {}),
}));
vi.mock("@/app/(app)/sites/[siteId]/articles/[articleId]/actions", () => actions);

import { ArticleChat, type ArticleChatProps } from "@/components/site/article-chat";

/** A response whose body the test feeds chunk by chunk. */
function controlledStream() {
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (c) => { ctrl = c; } });
  const enc = new TextEncoder();
  return {
    response: { ok: true, status: 200, body, json: async () => ({}) },
    push: (s: string) => ctrl.enqueue(enc.encode(s)),
    close: () => ctrl.close(),
  };
}

const opening: ArticleMessage = { id: "m1", role: "assistant", content: "Hi! What makes your plush special?" };
const base: ArticleChatProps = {
  siteId: "s1",
  articleId: "a1",
  topic: { title: "How to clean a plush", intent: "informational" },
  messages: [opening],
  readyToWrite: false,
  needsReply: false,
  voicePending: false,
};
const show = (over: Partial<ArticleChatProps> = {}) => render(<ArticleChat {...base} {...over} />);
const sendButton = () => screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
const composer = () => screen.getByRole("textbox", { name: "Your answer" }) as HTMLTextAreaElement;
const body = (call: unknown[]) => JSON.parse((call[1] as { body: string }).body) as { message: string | null };

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  router.refresh.mockClear();
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ArticleChat", () => {
  it("shows the topic, its intent and Write it now", () => {
    show();
    expect(screen.getByRole("heading", { name: "How to clean a plush" })).toBeTruthy();
    expect(screen.getByText("Informational")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Write it now" })).toBeTruthy();
    expect(screen.getByText(opening.content)).toBeTruthy();
  });

  it("streams text into the assistant bubble", async () => {
    const s = controlledStream();
    fetchMock.mockResolvedValueOnce(s.response);
    show();
    fireEvent.change(composer(), { target: { value: "We hand-wash every plush." } });
    fireEvent.click(sendButton());

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls[0][0]).toBe("/api/articles/a1/chat");
    expect(body(fetchMock.mock.calls[0])).toEqual({ message: "We hand-wash every plush." });
    // The owner's message shows at once, and the composer clears.
    expect(screen.getByText("We hand-wash every plush.")).toBeTruthy();
    expect(composer().value).toBe("");

    await act(async () => s.push("Great. "));
    await waitFor(() => expect(screen.getByTestId("streaming-reply").textContent).toBe("Great. "));
    await act(async () => s.push("How long does it take?"));
    await waitFor(() => expect(screen.getByTestId("streaming-reply").textContent).toBe("Great. How long does it take?"));
    expect(router.refresh).not.toHaveBeenCalled();

    await act(async () => s.close());
    await waitFor(() => expect(router.refresh).toHaveBeenCalled());
  });

  it("asks for the opening question once on an empty transcript", async () => {
    const s = controlledStream();
    fetchMock.mockResolvedValue(s.response);
    const { rerender } = show({ messages: [] });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(body(fetchMock.mock.calls[0])).toEqual({ message: null });
    rerender(<ArticleChat {...base} messages={[]} />);
    await act(async () => s.close());
    rerender(<ArticleChat {...base} messages={[]} />);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("waits while the voice is being built, then asks the opening question", async () => {
    fetchMock.mockResolvedValue(controlledStream().response);
    const { rerender } = show({ messages: [], voicePending: true });
    expect(screen.getByText("Reading your site to learn your voice…")).toBeTruthy();
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).not.toHaveBeenCalled();
    rerender(<ArticleChat {...base} messages={[]} voicePending={false} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(body(fetchMock.mock.calls[0])).toEqual({ message: null });
  });

  it("disables Send while streaming", async () => {
    const s = controlledStream();
    fetchMock.mockResolvedValueOnce(s.response);
    show();
    fireEvent.change(composer(), { target: { value: "Answer" } });
    expect(sendButton().disabled).toBe(false);
    fireEvent.click(sendButton());
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    fireEvent.change(composer(), { target: { value: "Another" } });
    expect(sendButton().disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Write it now" }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => {
      s.push("Ok.");
      s.close();
    });
    await waitFor(() => expect(composer().disabled).toBe(false));
    fireEvent.change(composer(), { target: { value: "Another" } });
    expect(sendButton().disabled).toBe(false);
  });

  it("a failed reply offers Try again, which posts null without resending the text", async () => {
    const s = controlledStream();
    fetchMock.mockResolvedValueOnce(s.response);
    show({ messages: [opening, { id: "m2", role: "owner", content: "We hand-wash." }], needsReply: true });
    expect(screen.getByText(INTERVIEW_FAILED_COPY)).toBeTruthy();
    expect(composer().disabled).toBe(true);
    expect(sendButton().disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(body(fetchMock.mock.calls[0])).toEqual({ message: null });
  });

  it("a refusal shows its copy and gives the text back", async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 429, body: null, json: async () => ({ error: "rate_limited" }) });
    show();
    fireEvent.change(composer(), { target: { value: "My answer" } });
    fireEvent.click(sendButton());
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/quickly/));
    expect(composer().value).toBe("My answer");
  });

  it("a stream that breaks shows the failed copy with Try again", async () => {
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start: (c) => { ctrl = c; } });
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, body: stream, json: async () => ({}) });
    show();
    fireEvent.change(composer(), { target: { value: "My answer" } });
    fireEvent.click(sendButton());
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await act(async () => ctrl.error(new TypeError("network")));
    await waitFor(() => expect(screen.getByText(INTERVIEW_FAILED_COPY)).toBeTruthy());
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(router.refresh).toHaveBeenCalled();
  });

  it("a refused opening question shows why, with Try again", async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 403, body: null, json: async () => ({ error: "no_key" }) });
    show({ messages: [] });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Add your AI key in Settings so HUI can interview you."));
    fetchMock.mockResolvedValueOnce(controlledStream().response);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(body(fetchMock.mock.calls[1])).toEqual({ message: null });
  });

  it("a reply that was only the ready-to-write call (no text) is not a failure", async () => {
    const s = controlledStream();
    fetchMock.mockResolvedValueOnce(s.response);
    show();
    fireEvent.change(composer(), { target: { value: "That's everything." } });
    fireEvent.click(sendButton());
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await act(async () => s.close());
    await waitFor(() => expect(router.refresh).toHaveBeenCalled());
    expect(screen.queryByText(INTERVIEW_FAILED_COPY)).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("the ready banner keeps the chat open: the owner can still add a detail", async () => {
    const s = controlledStream();
    fetchMock.mockResolvedValueOnce(s.response);
    show({ messages: [opening, { id: "m2", role: "owner", content: "We hand-wash." }, { id: "m3", role: "assistant", content: "I have what I need. Write the article?" }], readyToWrite: true });
    expect(screen.getByText("I have what I need. Write the article?", { selector: "p.font-medium" })).toBeTruthy();
    expect(screen.queryByText(INTERVIEW_FAILED_COPY)).toBeNull();
    expect(composer().disabled).toBe(false);
    fireEvent.change(composer(), { target: { value: "One more thing: we use cold water." } });
    fireEvent.click(sendButton());
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(body(fetchMock.mock.calls[0])).toEqual({ message: "One more thing: we use cold water." });
  });

  it("a request that never reached HUI gives the text back", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("network"));
    show();
    fireEvent.change(composer(), { target: { value: "My answer" } });
    fireEvent.click(sendButton());
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/didn't send/));
    expect(composer().value).toBe("My answer");
  });

  it("shows the ready banner when the interviewer has enough", () => {
    show({ readyToWrite: true });
    expect(screen.getByText("I have what I need. Write the article?")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Write it now" })).toHaveLength(2);
  });
});
