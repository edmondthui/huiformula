import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const nav = vi.hoisted(() => ({ replace: vi.fn(), url: "example.com" }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: nav.replace, push: vi.fn() }),
  useSearchParams: () => new URLSearchParams({ url: nav.url }),
}));

import { WaitlistForm } from "@/components/waitlist-form";
import { StartAudit } from "@/components/start-audit";

type Opts = { callback?: (t: string) => void; sitekey: string; theme?: string };
let rendered: Opts[];
let fakeTurnstile: { render: ReturnType<typeof vi.fn>; reset: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn> };
const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();

beforeEach(() => {
  rendered = [];
  fakeTurnstile = {
    render: vi.fn((_el: HTMLElement, opts: Opts) => {
      rendered.push(opts);
      return `w${rendered.length}`;
    }),
    reset: vi.fn(),
    remove: vi.fn(),
  };
  window.turnstile = fakeTurnstile as unknown as Window["turnstile"];
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  nav.replace.mockReset();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  delete window.turnstile;
});

const sentBody = (i = 0) => JSON.parse(fetchMock.mock.calls[i]![1].body as string);

describe("WaitlistForm + Turnstile", () => {
  it("no site key: no widget, posts { email } exactly as before", async () => {
    vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "");
    fetchMock.mockResolvedValue(Response.json({ ok: true }));
    render(<WaitlistForm />);
    expect(screen.queryByTestId("turnstile-widget")).toBeNull();
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "a@b.co" } });
    fireEvent.click(screen.getByRole("button", { name: "Notify me" }));
    await screen.findByRole("status");
    expect(sentBody()).toEqual({ email: "a@b.co" });
    expect(fakeTurnstile.render).not.toHaveBeenCalled();
  });

  it("site key set: renders a dark widget and sends its token", async () => {
    vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "site-1");
    fetchMock.mockResolvedValue(Response.json({ ok: true }));
    render(<WaitlistForm />);
    expect(screen.getByTestId("turnstile-widget")).toBeTruthy();
    await waitFor(() => expect(rendered).toHaveLength(1));
    expect(rendered[0]).toMatchObject({ sitekey: "site-1", theme: "dark" });
    act(() => rendered[0]!.callback!("tok-1"));
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "a@b.co" } });
    fireEvent.click(screen.getByRole("button", { name: "Notify me" }));
    await screen.findByRole("status");
    expect(sentBody()).toEqual({ email: "a@b.co", turnstileToken: "tok-1" });
  });

  it("captcha_failed: friendly message and a widget reset for the retry", async () => {
    vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "site-1");
    fetchMock.mockResolvedValue(Response.json({ error: "captcha_failed" }, { status: 400 }));
    render(<WaitlistForm />);
    await waitFor(() => expect(rendered).toHaveLength(1));
    act(() => rendered[0]!.callback!("tok-1"));
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "a@b.co" } });
    fireEvent.click(screen.getByRole("button", { name: "Notify me" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("could not confirm you are a person");
    expect(fakeTurnstile.reset).toHaveBeenCalledWith("w1");
  });

  it("submitting before the token arrives does not post", async () => {
    vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "site-1");
    render(<WaitlistForm />);
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "a@b.co" } });
    fireEvent.click(screen.getByRole("button", { name: "Notify me" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("security check");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("StartAudit + Turnstile", () => {
  it("no site key: no widget, requests { url } straight away", async () => {
    vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "");
    fetchMock.mockResolvedValue(Response.json({ kind: "started", runId: "r1" }));
    render(<StartAudit />);
    expect(screen.queryByTestId("turnstile-widget")).toBeNull();
    await waitFor(() => expect(nav.replace).toHaveBeenCalledWith("/audits/r1"));
    expect(sentBody()).toEqual({ url: "example.com" });
  });

  it("site key set: waits for the token, then sends it", async () => {
    vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "site-1");
    fetchMock.mockResolvedValue(Response.json({ kind: "started", runId: "r1" }));
    render(<StartAudit />);
    expect(screen.getByTestId("turnstile-widget")).toBeTruthy();
    await waitFor(() => expect(rendered).toHaveLength(1));
    expect(fetchMock).not.toHaveBeenCalled();
    act(() => rendered[0]!.callback!("tok-1"));
    await waitFor(() => expect(nav.replace).toHaveBeenCalledWith("/audits/r1"));
    expect(sentBody()).toEqual({ url: "example.com", turnstileToken: "tok-1" });
  });

  it("captcha_failed: friendly message, Try again gets a fresh token and re-requests", async () => {
    vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "site-1");
    fetchMock
      .mockResolvedValueOnce(Response.json({ error: "captcha_failed" }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ kind: "started", runId: "r2" }));
    render(<StartAudit />);
    await waitFor(() => expect(rendered).toHaveLength(1));
    act(() => rendered[0]!.callback!("tok-1"));
    expect(await screen.findByRole("alert")).toHaveTextContent("could not confirm you are a person");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(rendered).toHaveLength(2));
    act(() => rendered[1]!.callback!("tok-2"));
    await waitFor(() => expect(nav.replace).toHaveBeenCalledWith("/audits/r2"));
    expect(sentBody(1)).toEqual({ url: "example.com", turnstileToken: "tok-2" });
  });
});
