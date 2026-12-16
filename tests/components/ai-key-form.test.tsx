import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AiKeyPanel } from "@/components/account/ai-key-form";
import type { CredentialSummary, KeyRun } from "@/lib/ai/credentials";

const testAiKey = vi.hoisted(() => vi.fn(async (_input: { provider: string; apiKey: string }) => ({ ok: true }) as { ok: true } | { ok: false; error: string }));
vi.mock("@/app/(app)/account/ai/actions", () => ({ saveAiKey: async () => ({}), removeAiKey: async () => {}, testAiKey }));

const summary: CredentialSummary = {
  provider: "anthropic", model: "claude-sonnet-4-5", writerModel: null, baseUrl: null,
  keyMask: "••••1234", monthlyTokenCap: null, tested: true, writerTested: false, autoModels: false,
};
const run = (o: Partial<KeyRun> = {}): KeyRun => ({
  runId: "r1", createdAt: new Date("2026-12-10T10:00:00Z"), siteDomain: "example.com", type: "daily",
  tokensUsed: 1234, estimatedCostUsd: 0.0123, ...o,
});
const options = (label: string | RegExp) =>
  Array.from(screen.getByLabelText(label).querySelectorAll("option")).map((o) => o.textContent);
const submitted = (name: string) =>
  (document.querySelector(`input[name="${name}"]`) as HTMLInputElement | null)?.value;
const base = { summary: null, tokensThisMonth: 0, runs: [] as KeyRun[], flash: undefined };

describe("AiKeyPanel", () => {
  it("renders the empty form with the required controls", () => {
    render(<AiKeyPanel {...base} />);
    const providers = Array.from(screen.getByLabelText("Provider").querySelectorAll("option")).map((o) => o.textContent);
    expect(providers).toEqual(["Anthropic", "Google", "OpenAI", "OpenAI-compatible"]);
    expect(screen.getByLabelText("Model").tagName).toBe("SELECT");
    expect(screen.getByLabelText(/Writer model/).tagName).toBe("SELECT");
    expect(screen.queryByLabelText(/Base URL/)).toBeNull();
    fireEvent.change(screen.getByLabelText("Provider"), { target: { value: "openai_compatible" } });
    expect(screen.getByLabelText(/Base URL/)).toBeTruthy();
    expect(screen.getByLabelText("Model").tagName).toBe("INPUT");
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
  it("no saved key: models, Optimize and save stay greyed out until the key passes Test key", async () => {
    render(<AiKeyPanel {...base} />);
    const model = screen.getByLabelText("Model") as HTMLSelectElement;
    const toggle = screen.getByRole("switch", { name: /Optimize models automatically/ }) as HTMLInputElement;
    const save = screen.getByRole("button", { name: "Check and save" }) as HTMLButtonElement;
    const testBtn = screen.getByRole("button", { name: "Test key" }) as HTMLButtonElement;
    expect([model.disabled, toggle.disabled, save.disabled, testBtn.disabled]).toEqual([true, true, true, true]);
    expect(screen.getByText("Test your key to choose models.")).toBeTruthy();

    testAiKey.mockResolvedValueOnce({ ok: false, error: "The provider rejected this API key." });
    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "sk-ant-typed-1234" } });
    fireEvent.click(testBtn);
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "The provider rejected this API key.");
    expect(model.disabled).toBe(true);

    fireEvent.click(testBtn);
    expect(await screen.findByText(/Your key works with Anthropic/)).toBeTruthy();
    expect(testAiKey).toHaveBeenLastCalledWith(expect.objectContaining({ provider: "anthropic", apiKey: "sk-ant-typed-1234" }));
    expect([(screen.getByLabelText("Model") as HTMLSelectElement).disabled, toggle.disabled, save.disabled]).toEqual([false, false, false]);

    // Changing the key (or the provider) locks the models again until it is tested.
    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "sk-ant-other-9999" } });
    expect((screen.getByLabelText("Model") as HTMLSelectElement).disabled).toBe(true);
    expect(save.disabled).toBe(true);
  });
  it("Optimize models automatically: hides the pickers and says which model does what; off for OpenAI-compatible", () => {
    render(<AiKeyPanel {...base} summary={summary} />);
    const toggle = screen.getByRole("switch", { name: /Optimize models automatically/ }) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    expect(toggle.checked).toBe(true);
    expect(screen.queryByLabelText("Model")).toBeNull();
    expect(screen.queryByLabelText(/Writer model/)).toBeNull();
    expect(screen.getByText("Claude Haiku 5.5")).toBeTruthy();
    expect(screen.getByText("Claude Opus 5.5")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Provider"), { target: { value: "openai_compatible" } });
    expect((screen.getByRole("switch") as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByLabelText("Model")).toBeTruthy();
  });
  it("a key saved with automatic models shows the switch on", () => {
    render(<AiKeyPanel {...base} summary={{ ...summary, autoModels: true }} />);
    expect((screen.getByRole("switch") as HTMLInputElement).checked).toBe(true);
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
    expect((screen.getByLabelText("Model") as HTMLSelectElement).value).toBe("gemini-3.5-flash-lite");
    expect(submitted("model")).toBe("gemini-3.5-flash-lite");
  });
  it("lists each provider's models and switches the list with the provider", () => {
    render(<AiKeyPanel {...base} />);
    expect(options("Model")).toContain("Claude Sonnet 5.5");
    expect(options("Model").at(-1)).toBe("Other model…");
    fireEvent.change(screen.getByLabelText("Provider"), { target: { value: "openai" } });
    expect(options("Model")).toContain("GPT-6.2 Sol");
    expect(options("Model")).not.toContain("Claude Sonnet 5.5");
    expect(submitted("model")).toBe("gpt-6-luna");
    expect(submitted("writerModel")).toBe("");
  });
  it("lets the owner type any other model", () => {
    render(<AiKeyPanel {...base} />);
    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "__other__" } });
    const name = screen.getByLabelText("Model name") as HTMLInputElement;
    expect(name.required).toBe(true);
    fireEvent.change(name, { target: { value: "claude-custom-1" } });
    expect(submitted("model")).toBe("claude-custom-1");
  });
  it("shows a saved model that isn't listed as other, filled in", () => {
    render(<AiKeyPanel {...base} summary={{ ...summary, model: "claude-old-1", writerModel: "claude-opus-5-5" }} />);
    expect((screen.getByLabelText("Model") as HTMLSelectElement).value).toBe("__other__");
    expect((screen.getByLabelText("Model name") as HTMLInputElement).value).toBe("claude-old-1");
    expect((screen.getByLabelText(/Writer model/) as HTMLSelectElement).value).toBe("claude-opus-5-5");
  });
  it("defaults the writer model to the main model", () => {
    render(<AiKeyPanel {...base} />);
    expect(options(/Writer model/)[0]).toBe("Same as main model");
    expect(submitted("writerModel")).toBe("");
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
