import { act, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { AuditProgress } from "@/components/audit-progress";

const refresh = vi.fn();
// Like Next, useRouter returns a stable object.
const router = { refresh };
vi.mock("next/navigation", () => ({ useRouter: () => router }));

const hook = vi.fn();
vi.mock("@trigger.dev/react-hooks", () => ({ useRealtimeRun: (...a: unknown[]) => hook(...a) }));

const props = { runId: "r1", domain: "example.com", siteUrl: "https://example.com/", initialError: "HUI could not complete this audit." } as const;
const realtime = { triggerRunId: "run_1", token: "tok" };
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
const bad = (status: number) => ({ ok: false, status, json: async () => ({}) });

beforeEach(() => {
  refresh.mockReset();
  hook.mockReset();
  hook.mockReturnValue({ run: undefined, error: undefined });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("AuditProgress failed state", () => {
  it("free run: truthful copy with a link to request a new free audit for this site", () => {
    render(<AuditProgress {...props} mode="free" initialStatus="failed" realtime={null} />);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("HUI could not complete this audit.");
    expect(alert).not.toHaveTextContent(/dashboard/i);
    const link = within(alert).getByRole("link", { name: /request a new free audit for this site/i });
    expect(link).toHaveAttribute("href", "/?url=https%3A%2F%2Fexample.com%2F");
  });

  it("beta run: Back to HUI goes to the dashboard", () => {
    render(<AuditProgress {...props} mode="beta" initialStatus="failed" realtime={null} />);
    expect(within(screen.getByRole("alert")).getByRole("link", { name: "Back to HUI" })).toHaveAttribute("href", "/dashboard");
  });

  it("paid run (a signed-in owner's full audit): Back to HUI goes to the dashboard", () => {
    render(<AuditProgress {...props} mode="paid" initialStatus="failed" realtime={null} />);
    expect(within(screen.getByRole("alert")).getByRole("link", { name: "Back to HUI" })).toHaveAttribute("href", "/dashboard");
  });

  it("paid run: no free-audit offer", () => {
    render(<AuditProgress {...props} mode="paid" initialStatus="failed" realtime={null} />);
    expect(within(screen.getByRole("alert")).queryByRole("link", { name: /free audit/i })).toBeNull();
  });
});

describe("AuditProgress live stages", () => {
  const renderRunning = (rt: typeof realtime | null = realtime) =>
    render(<AuditProgress {...props} mode="free" initialStatus="running" initialError={null} realtime={rt} />);

  it("subscribes with the per-run token and shows no current marker before metadata arrives", () => {
    vi.stubGlobal("fetch", vi.fn());
    renderRunning();
    expect(hook).toHaveBeenCalledWith("run_1", expect.objectContaining({ accessToken: "tok", enabled: true }));
    expect(document.querySelector('[aria-current="step"]')).toBeNull();
  });

  it("marks the stage from run metadata current and earlier ones done, and announces it", () => {
    vi.stubGlobal("fetch", vi.fn());
    hook.mockReturnValue({ run: { status: "EXECUTING", metadata: { stage: "ai_review" } }, error: undefined });
    renderRunning();
    expect(document.querySelector('[aria-current="step"]')).toHaveTextContent("AI review");
    const items = screen.getAllByRole("listitem");
    expect(items[0]).toHaveAttribute("data-state", "done");
    expect(items[2]).toHaveAttribute("data-state", "done");
    expect(items[4]).toHaveAttribute("data-state", "todo");
    expect(screen.getByTestId("stage-announcer")).toHaveAttribute("aria-live", "polite");
    expect(screen.getByTestId("stage-announcer")).toHaveTextContent("AI review");
  });

  it("COMPLETED + DB succeeded: fetches once and refreshes the page", async () => {
    const fetchMock = vi.fn(async () => ok({ status: "succeeded" }));
    vi.stubGlobal("fetch", fetchMock);
    hook.mockReturnValue({ run: { status: "COMPLETED", metadata: { stage: "scoring" } }, error: undefined });
    renderRunning();
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("COMPLETED + DB failed: shows the failed UI with the fixed error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ok({ status: "failed", error: "HUI could not complete this audit. Fixed copy." })));
    hook.mockReturnValue({ run: { status: "COMPLETED", metadata: {} }, error: undefined });
    renderRunning();
    expect(await screen.findByRole("alert")).toHaveTextContent("Fixed copy.");
    expect(refresh).not.toHaveBeenCalled();
  });

  it("a crashed Trigger run resolves from the DB status too", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ok({ status: "failed", error: "HUI could not complete this audit." })));
    hook.mockReturnValue({ run: { status: "CRASHED", metadata: {} }, error: undefined });
    renderRunning();
    expect(await screen.findByRole("alert")).toBeInTheDocument();
  });
});

describe("AuditProgress queued copy", () => {
  it.each([{ status: "EXECUTING", metadata: {} }, { status: "QUEUED", metadata: { stage: "crawling" } }])(
    "switches from queued copy to running copy when realtime shows the run started (%j)",
    (run) => {
      vi.stubGlobal("fetch", vi.fn());
      hook.mockReturnValue({ run, error: undefined });
      render(<AuditProgress {...props} mode="free" initialStatus="queued" initialError={null} realtime={realtime} />);
      expect(screen.queryByText(/waiting its turn/i)).toBeNull();
      expect(screen.queryByText(/email you/i)).toBeNull();
      expect(screen.getByRole("heading", { name: /auditing example\.com/i })).toBeInTheDocument();
    },
  );

  it("keeps queued copy while realtime has not started", () => {
    vi.stubGlobal("fetch", vi.fn());
    hook.mockReturnValue({ run: { status: "QUEUED", metadata: {} }, error: undefined });
    render(<AuditProgress {...props} mode="free" initialStatus="queued" initialError={null} realtime={realtime} />);
    expect(screen.getByText(/waiting its turn/i)).toBeInTheDocument();
  });
});

describe("AuditProgress polling fallback", () => {
  const renderPolling = (rt: typeof realtime | null) =>
    render(<AuditProgress {...props} mode="free" initialStatus="queued" initialError={null} realtime={rt} />);

  it("realtime null: polls every 15s (not 3s) and refreshes when the run succeeds, then stops", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(ok({ status: "queued", realtime: null }))
      .mockResolvedValue(ok({ status: "succeeded", realtime: null }));
    vi.stubGlobal("fetch", fetchMock);
    renderPolling(null);
    expect(hook).not.toHaveBeenCalled();
    await act(async () => void (await vi.advanceTimersByTimeAsync(14_000)));
    expect(fetchMock).not.toHaveBeenCalled();
    await act(async () => void (await vi.advanceTimersByTimeAsync(1_000)));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => void (await vi.advanceTimersByTimeAsync(15_000)));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(refresh).toHaveBeenCalledTimes(1);
    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("picks up a token from a poll and switches to realtime", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(async () => ok({ status: "running", realtime })));
    renderPolling(null);
    await act(async () => void (await vi.advanceTimersByTimeAsync(15_000)));
    expect(hook).toHaveBeenLastCalledWith("run_1", expect.objectContaining({ accessToken: "tok", enabled: true }));
  });

  it("after an error, a polled fresh token resubscribes and fast polling stops once data arrives", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => ok({ status: "running", realtime: { triggerRunId: "run_1", token: "tok2" } }));
    vi.stubGlobal("fetch", fetchMock);
    // Stable result objects, like the real hook.
    const errored = { run: undefined, error: new Error("expired") };
    const idle = { run: undefined, error: undefined };
    hook.mockImplementation((_id: string, o: { accessToken: string }) => (o.accessToken === "tok" ? errored : idle));
    renderPolling(realtime);
    await act(async () => void (await vi.advanceTimersByTimeAsync(15_000)));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(hook).toHaveBeenCalledWith("run_1", expect.objectContaining({ accessToken: "tok2", enabled: true }));
    // New subscription has delivered nothing yet: still polling.
    await act(async () => void (await vi.advanceTimersByTimeAsync(15_000)));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const flowing = { run: { status: "EXECUTING", metadata: { stage: "checking" } }, error: undefined };
    hook.mockImplementation(() => flowing);
    await act(async () => void (await vi.advanceTimersByTimeAsync(15_000)));
    const calls = fetchMock.mock.calls.length;
    // Healthy again: only the slow safety check (every 20s), and it never swaps the token.
    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    expect(fetchMock).toHaveBeenCalledTimes(calls + 3);
    expect(hook).toHaveBeenLastCalledWith("run_1", expect.objectContaining({ accessToken: "tok2" }));
  });

  it("a hidden tab pauses the checks; coming back checks once straight away", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn<(url: string) => Promise<ReturnType<typeof ok>>>(async () => ok({ status: "running", realtime: null }));
    vi.stubGlobal("fetch", fetchMock);
    hook.mockReturnValue({ run: { status: "EXECUTING", metadata: { stage: "crawling" } }, error: undefined });
    let state: DocumentVisibilityState = "hidden";
    const spy = vi.spyOn(document, "visibilityState", "get").mockImplementation(() => state);
    onTestFinished(() => spy.mockRestore());
    renderPolling(realtime);
    await act(async () => void (await vi.advanceTimersByTimeAsync(120_000)));
    expect(fetchMock).not.toHaveBeenCalled();
    state = "visible";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/runs/r1?realtime=0");
    await act(async () => void (await vi.advanceTimersByTimeAsync(20_000)));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("a healthy-looking stream that stalls: the safety check finds the run succeeded and refreshes", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn<(url: string) => Promise<ReturnType<typeof ok>>>(async () => ok({ status: "succeeded", realtime: null }));
    vi.stubGlobal("fetch", fetchMock);
    hook.mockReturnValue({ run: { status: "EXECUTING", metadata: { stage: "scoring" } }, error: undefined });
    renderPolling(realtime);
    await act(async () => void (await vi.advanceTimersByTimeAsync(19_000)));
    expect(fetchMock).not.toHaveBeenCalled();
    await act(async () => void (await vi.advanceTimersByTimeAsync(1_000)));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/runs/r1?realtime=0");
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/your report is ready/i)).toBeInTheDocument();
    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("falls back to polling when the realtime hook errors", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => ok({ status: "running", realtime }));
    vi.stubGlobal("fetch", fetchMock);
    hook.mockReturnValue({ run: undefined, error: new Error("ws down") });
    renderPolling(realtime);
    await act(async () => void (await vi.advanceTimersByTimeAsync(15_000)));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([401, 404])("%i stops polling and asks to sign in again", async (status) => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => bad(status));
    vi.stubGlobal("fetch", fetchMock);
    renderPolling(null);
    await act(async () => void (await vi.advanceTimersByTimeAsync(15_000)));
    expect(screen.getByText(/sign in again to see this audit/i)).toBeInTheDocument();
    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("AuditProgress skipped (site paused)", () => {
  const PAUSED = "Skipped: this site is paused because it is over your plan's site limit.";

  it("says the audit was skipped, not failed, and nothing was spent", () => {
    render(<AuditProgress {...props} mode="paid" initialStatus="skipped" initialError={PAUSED} realtime={null} />);
    expect(screen.queryByRole("alert")).toBeNull();
    const box = screen.getByRole("status");
    expect(box).toHaveTextContent(`HUI skipped this audit of example.com`);
    expect(box).toHaveTextContent(PAUSED);
    expect(box).toHaveTextContent("Nothing was spent on your AI key.");
    expect(within(box).getByRole("link", { name: "See plans" })).toHaveAttribute("href", "/pricing");
    expect(within(box).getByRole("link", { name: "Back to HUI" })).toHaveAttribute("href", "/dashboard");
  });

  it("a Shopify-route account's See plans goes to the picker", () => {
    render(<AuditProgress {...props} mode="paid" initialStatus="skipped" initialError={PAUSED} realtime={null} plansHref="/dashboard/billing/plan" />);
    expect(screen.getByRole("link", { name: "See plans" })).toHaveAttribute("href", "/dashboard/billing/plan");
  });

  it("a poll that finds the run skipped shows the skipped copy without refreshing", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => ok({ status: "skipped", error: PAUSED }));
    vi.stubGlobal("fetch", fetchMock);
    render(<AuditProgress {...props} mode="paid" initialStatus="queued" initialError={null} realtime={null} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(screen.getByRole("status")).toHaveTextContent("HUI skipped this audit");
    expect(refresh).not.toHaveBeenCalled();
  });
});
