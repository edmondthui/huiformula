import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { VoiceStoryState } from "@/app/(app)/sites/[siteId]/settings/actions";

const actions = vi.hoisted(() => ({ saveVoiceStory: vi.fn(), rebuildVoice: vi.fn(async () => {}) }));
vi.mock("@/app/(app)/sites/[siteId]/settings/actions", () => actions);

import { VoiceStoryForm } from "@/components/site/voice-story-form";

const props: Parameters<typeof VoiceStoryForm>[0] = {
  siteId: "s1",
  voice: "saved voice",
  story: "saved story",
  updatedAt: "2026-12-15T10:00:00.000Z",
  full: false,
  canRebuild: true,
  rebuildBlocked: null,
  voiceBuilding: false,
};
const show = (over: Partial<Parameters<typeof VoiceStoryForm>[0]> = {}) => render(<VoiceStoryForm {...props} {...over} />);
const voiceBox = () => screen.getByLabelText("Voice") as HTMLTextAreaElement;
const storyBox = () => screen.getByLabelText("Story") as HTMLTextAreaElement;
const save = async () => {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save voice and story" }));
  });
};
const sentVersion = (call: number) => (actions.saveVoiceStory.mock.calls[call][2] as FormData).get("expectedUpdatedAt");

beforeEach(() => {
  actions.saveVoiceStory.mockReset();
  actions.rebuildVoice.mockClear();
});

describe("VoiceStoryForm", () => {
  it("shows both files with character counters against 6,000 and 30,000", () => {
    show();
    expect(voiceBox().value).toBe("saved voice");
    expect(screen.getByText("11 / 6,000")).toBeTruthy();
    expect(screen.getByText("11 / 30,000")).toBeTruthy();
    fireEvent.change(voiceBox(), { target: { value: "x".repeat(6_001) } });
    expect((screen.getByRole("button", { name: "Save voice and story" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("sends the loaded version with the typed text", async () => {
    actions.saveVoiceStory.mockResolvedValue({ status: "saved", updatedAt: "2026-12-15T11:00:00.000Z" } satisfies VoiceStoryState);
    show();
    fireEvent.change(voiceBox(), { target: { value: "new voice" } });
    await save();
    const fd = actions.saveVoiceStory.mock.calls[0][2] as FormData;
    expect(fd.get("voice")).toBe("new voice");
    expect(fd.get("story")).toBe("saved story");
    expect(sentVersion(0)).toBe(props.updatedAt);
    await waitFor(() => expect(screen.getByText("Voice and story saved.")).toBeTruthy());
  });

  it("after a save the next save names the new version", async () => {
    actions.saveVoiceStory.mockResolvedValue({ status: "saved", updatedAt: "2026-12-15T11:00:00.000Z" });
    show();
    await save();
    await save();
    expect(sentVersion(1)).toBe("2026-12-15T11:00:00.000Z");
  });

  it("form shows the stale text and keeps the owner's typed text in a notice", async () => {
    actions.saveVoiceStory.mockResolvedValueOnce({ status: "stale", voice: "AI voice", story: "AI story", updatedAt: "2026-12-15T12:00:00.000Z" });
    show();
    fireEvent.change(voiceBox(), { target: { value: "my typed voice" } });
    fireEvent.change(storyBox(), { target: { value: "my typed story" } });
    await save();
    // current saved text is in the boxes
    await waitFor(() => expect(voiceBox().value).toBe("AI voice"));
    expect(storyBox().value).toBe("AI story");
    // the owner's text is kept, copyable, in the notice
    expect((screen.getByLabelText("Your voice text") as HTMLTextAreaElement).value).toBe("my typed voice");
    expect((screen.getByLabelText("Your story text") as HTMLTextAreaElement).value).toBe("my typed story");
    expect(screen.getByRole("alert").textContent).toContain("nothing was saved");
    // the next save works against the current version
    actions.saveVoiceStory.mockResolvedValueOnce({ status: "saved", updatedAt: "2026-12-15T13:00:00.000Z" });
    await save();
    expect(sentVersion(1)).toBe("2026-12-15T12:00:00.000Z");
    await waitFor(() => expect(screen.queryByLabelText("Your voice text")).toBeNull());
  });

  it("explains a too-long refusal", async () => {
    actions.saveVoiceStory.mockResolvedValue({ status: "too_long" });
    show();
    await save();
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("over its limit"));
    expect(voiceBox().value).toBe("saved voice");
  });

  it("shows the full notice only when a file is full", () => {
    const { unmount } = show();
    expect(screen.queryByText(/is full/)).toBeNull();
    unmount();
    show({ full: true });
    expect(screen.getByText(/is full/)).toBeTruthy();
  });

  it("disables Rebuild while its action is pending, so a second click can't start another", async () => {
    let finish!: () => void;
    actions.rebuildVoice.mockImplementationOnce(() => new Promise<void>((r) => { finish = r; }));
    show();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Rebuild from my site" }));
    });
    const busy = screen.getByRole("button", { name: "Reading your site…" }) as HTMLButtonElement;
    expect(busy.disabled).toBe(true);
    await act(async () => {
      fireEvent.click(busy);
    });
    expect(actions.rebuildVoice).toHaveBeenCalledTimes(1);
    await act(async () => {
      finish();
    });
    await waitFor(() => expect((screen.getByRole("button", { name: "Rebuild from my site" }) as HTMLButtonElement).disabled).toBe(false));
  });

  it("offers Rebuild from my site only while never edited, and disables it while a run is going or blocked", () => {
    const { unmount } = show();
    expect((screen.getByRole("button", { name: "Rebuild from my site" }) as HTMLButtonElement).disabled).toBe(false);
    unmount();
    const b = show({ voiceBuilding: true });
    expect((screen.getByRole("button", { name: "Reading your site…" }) as HTMLButtonElement).disabled).toBe(true);
    b.unmount();
    const c = show({ rebuildBlocked: "Paused." });
    expect((screen.getByRole("button", { name: "Rebuild from my site" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Paused.")).toBeTruthy();
    c.unmount();
    show({ canRebuild: false });
    expect(screen.queryByRole("button", { name: /Rebuild/ })).toBeNull();
  });
});
