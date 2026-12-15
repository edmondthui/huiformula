import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AiKeyPanel } from "@/components/account/ai-key-form";
import type { CredentialSummary, KeyRun } from "@/lib/ai/credentials";

vi.mock("@/app/(app)/account/ai/actions", () => ({ saveAiKey: async () => ({}), removeAiKey: async () => {} }));

const summary: CredentialSummary = {
  provider: "anthropic", model: "claude-sonnet-4-5", writerModel: null, baseUrl: null,
  keyMask: "••••1234", monthlyTokenCap: null, tested: true, writerTested: false,
};
const run = (o: Partial<KeyRun> = {}): KeyRun => ({
  runId: "r1", createdAt: new Date("2026-12-10T10:00:00Z"), siteDomain: "example.com", type: "daily",
  tokensUsed: 1234, estimatedCostUsd: 0.0123, ...o,
});
const base = { summary: null, tokensThisMonth: 0, runs: [] as KeyRun[], flash: undefined };

describe("AiKeyPanel", () => {
  it("renders the empty form with the required controls", () => {
    render(<AiKeyPanel {...base} />);
    const providers = Array.from(screen.getByLabelText("Provider").querySelectorAll("option")).map((o) => o.textContent);
    expect(providers).toEqual(["Anthropic", "Google", "OpenAI", "OpenAI-compatible"]);
    expect(screen.getByLabelText("Model")).toBeTruthy();
    expect(screen.getByLabelText(/Writer model/)).toBeTruthy();
    expect(screen.queryByLabelText(/Base URL/)).toBeNull();
    fireEvent.change(screen.getByLabelText("Provider"), { target: { value: "openai_compatible" } });
    expect(screen.getByLabelText(/Base URL/)).toBeTruthy();
    const key = screen.getByLabelText("API key") as HTMLInputElement;
    expect(key.type).toBe("password");
    expect(key.autocomplete).toBe("off");
    expect(key.placeholder).toBe("");
    expect(key.defaultValue).toBe("");
    expect(screen.getByLabelText(/Monthly token limit/)).toBeTruthy();
    expect(screen.queryByText(/Leave blank/)).toBeNull();
  });
  it("shows the mask and keep-key hint, never the key, when a key exists", () => {
    const { container } = render(<AiKeyPanel {...base} summary={summary} />);
    expect(screen.getByText(/••••1234/)).toBeTruthy();
    expect(screen.getByText("Leave blank to keep your current key")).toBeTruthy();
    expect((screen.getByLabelText("API key") as HTMLInputElement).value).toBe("");
    expect(container.innerHTML).not.toMatch(/sk-/);
    expect(screen.getByRole("button", { name: /Remove key/ })).toBeTruthy();
  });
  it("warns for untested models only", () => {
    const warn = "This model hasn't been tested with HUI. Results may be less reliable.";
    const { rerender } = render(<AiKeyPanel {...base} summary={summary} />);
    expect(screen.queryByText(warn)).toBeNull();
    rerender(<AiKeyPanel {...base} summary={{ ...summary, tested: false }} />);
    expect(screen.getByText(warn)).toBeTruthy();
  });
  it("shows tokens this month and the last runs with cost or unavailable", () => {
    render(<AiKeyPanel {...base} summary={summary} tokensThisMonth={98765} runs={[run(), run({ runId: "r2", estimatedCostUsd: null, siteDomain: "other.com" })]} />);
    expect(screen.getByText(/Tokens this month: 98,765/)).toBeTruthy();
    expect(screen.getByText("example.com")).toBeTruthy();
    expect(screen.getByText(/\$0\.0123 \(estimated\)/)).toBeTruthy();
    expect(screen.getByText("Cost estimate unavailable")).toBeTruthy();
  });
  it("names run types as the product does", () => {
    render(<AiKeyPanel {...base} summary={summary} runs={[run({ type: "audit" }), run({ runId: "r2", type: "proposal" })]} />);
    expect(screen.getByText("Full audit")).toBeTruthy();
    expect(screen.getByText("Proposed fixes")).toBeTruthy();
    expect(screen.queryByText("proposal")).toBeNull();
  });
  it("labels topics runs", () => {
    render(<AiKeyPanel {...base} summary={summary} runs={[run({ type: "topics" })]} />);
    expect(screen.getByText("Topic suggestions")).toBeTruthy();
  });
  it("offers a free Google AI Studio key when no key is saved", () => {
    render(<AiKeyPanel {...base} />);
    const link = screen.getByRole("link", { name: /Get a free key from Google AI Studio/ }) as HTMLAnchorElement;
    expect(link.href).toBe("https://aistudio.google.com/apikey");
    expect(link.target).toBe("_blank");
    expect(link.rel).toContain("noopener");
  });
  it("fills in Google and a Gemini model when asked", () => {
    render(<AiKeyPanel {...base} />);
    fireEvent.click(screen.getByRole("button", { name: /Use Google settings/ }));
    expect((screen.getByLabelText("Provider") as HTMLSelectElement).value).toBe("google");
    expect((screen.getByLabelText("Model") as HTMLInputElement).value).toBe("gemini-2.5-flash-lite");
  });
  it("hides the get-a-key help once a key is saved", () => {
    render(<AiKeyPanel {...base} summary={summary} />);
    expect(screen.queryByRole("link", { name: /Google AI Studio/ })).toBeNull();
  });
  it("shows flash messages", () => {
    render(<AiKeyPanel {...base} flash="saved" />);
    expect(screen.getByRole("status").textContent).toMatch(/saved/i);
  });
});
