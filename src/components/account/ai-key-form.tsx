"use client";

import { useActionState, useState } from "react";
import { removeAiKey, saveAiKey, type SaveAiKeyState } from "@/app/(app)/account/ai/actions";
import { Button } from "@/components/ui/button";
import type { CredentialSummary, KeyRun } from "@/lib/ai/credentials";
import type { ProviderId } from "@/lib/ai/providers";

const PROVIDERS: ReadonlyArray<{ id: ProviderId; label: string }> = [
  { id: "anthropic", label: "Anthropic" },
  { id: "google", label: "Google" },
  { id: "openai", label: "OpenAI" },
  { id: "openai_compatible", label: "OpenAI-compatible" },
];

/** Product names for the runs that use the owner's key. */
const RUN_TYPE_LABEL: Partial<Record<string, string>> = {
  audit: "Full audit",
  proposal: "Proposed fixes",
  topics: "Topic suggestions",
  voice: "Learning your voice",
  article: "Article writing",
  interview: "Interview reply",
};

const FLASH: Record<string, { text: string; error?: boolean }> = {
  saved: { text: "Your AI key was checked and saved." },
  removed: { text: "Your AI key was removed." },
  invalid: { text: "Those settings were not valid, so nothing was saved.", error: true },
};

/** The quickest key to get: free, no card, a Google sign-in. */
const QUICK_START = { provider: "google" as ProviderId, model: "gemini-2.5-flash-lite", url: "https://aistudio.google.com/apikey" };

const UNTESTED = "This model hasn't been tested with HUI. Results may be less reliable.";
const input = "h-10 w-full rounded-lg border border-ink-600 bg-ink-950 px-3 text-sm text-fog-100 outline-none transition-[border-color] duration-150 hover:border-ink-500 focus-visible:border-accent-500/60";
const initial: SaveAiKeyState = {};

function cost(usd: number | null): string {
  return usd === null ? "Cost estimate unavailable" : `$${usd.toFixed(4)} (estimated)`;
}

export function AiKeyPanel({
  summary,
  tokensThisMonth,
  runs,
  flash,
}: {
  summary: CredentialSummary | null;
  tokensThisMonth: number;
  runs: KeyRun[];
  flash?: string;
}) {
  const [state, action, pending] = useActionState(saveAiKey, initial);
  const [provider, setProvider] = useState<ProviderId>(summary?.provider ?? "anthropic");
  const [model, setModel] = useState(summary?.model ?? "");
  const note = flash ? FLASH[flash] : undefined;

  return (
    <div className="space-y-8">
      {note ? (
        <p role={note.error ? "alert" : "status"} className={`rounded-xl border px-4 py-3 text-sm text-fog-200 ${note.error ? "border-rose-400/25 bg-rose-400/[0.07]" : "border-emerald-400/20 bg-emerald-400/[0.06]"}`}>{note.text}</p>
      ) : null}

      {summary ? null : (
        <section aria-labelledby="ai-quick-start" className="space-y-3 rounded-2xl border border-ink-700 bg-ink-900 px-5 py-5">
          <h2 id="ai-quick-start" className="text-[15px] font-semibold tracking-[-0.01em]">Don&apos;t have an AI key?</h2>
          <p className="text-sm text-fog-300">Google gives one away free, no credit card needed. It takes about two minutes.</p>
          <ol className="list-decimal space-y-1 pl-5 text-sm text-fog-300">
            <li>
              <a href={QUICK_START.url} target="_blank" rel="noopener noreferrer" className="text-accent-400 underline underline-offset-2 hover:text-accent-300">Get a free key from Google AI Studio</a>. Sign in with your Google account and click Create API key.
            </li>
            <li>Copy the key.</li>
            <li>Fill in the Google settings below, then paste the key into API key.</li>
          </ol>
          <Button type="button" variant="outline" onClick={() => { setProvider(QUICK_START.provider); setModel(QUICK_START.model); }}>Use Google settings</Button>
        </section>
      )}

      <form action={action} className="space-y-5 rounded-2xl border border-ink-700 bg-ink-900 px-5 py-5">
        <div className="space-y-1.5">
          <label htmlFor="ai-provider" className="block text-sm font-medium text-fog-200">Provider</label>
          <select id="ai-provider" name="provider" value={provider} onChange={(e) => setProvider(e.target.value as ProviderId)} className={input}>
            {PROVIDERS.map((p) => (
              <option key={p.id} value={p.id}>{p.label}</option>
            ))}
          </select>
        </div>
        <div className="space-y-1.5">
          <label htmlFor="ai-model" className="block text-sm font-medium text-fog-200">Model</label>
          <input id="ai-model" name="model" type="text" required value={model} onChange={(e) => setModel(e.target.value)} autoComplete="off" className={input} />
          {summary && !summary.tested ? <p className="text-sm text-fog-400">{UNTESTED}</p> : null}
        </div>
        <div className="space-y-1.5">
          <label htmlFor="ai-writer" className="block text-sm font-medium text-fog-200">Writer model (optional)</label>
          <input id="ai-writer" name="writerModel" type="text" defaultValue={summary?.writerModel ?? ""} autoComplete="off" className={input} />
          {summary?.writerModel && !summary.writerTested ? <p className="text-sm text-fog-400">{UNTESTED}</p> : null}
        </div>
        {provider === "openai_compatible" ? (
          <div className="space-y-1.5">
            <label htmlFor="ai-base" className="block text-sm font-medium text-fog-200">Base URL</label>
            <input id="ai-base" name="baseUrl" type="url" required defaultValue={summary?.baseUrl ?? ""} autoComplete="off" className={input} />
          </div>
        ) : null}
        <div className="space-y-1.5">
          <label htmlFor="ai-key" className="block text-sm font-medium text-fog-200">API key</label>
          <input id="ai-key" name="apiKey" type="password" autoComplete="off" required={!summary} className={input} />
          {summary ? (
            <p className="text-sm text-fog-400">
              Current key: {summary.keyMask}. <span>Leave blank to keep your current key</span>
            </p>
          ) : null}
        </div>
        <div className="space-y-1.5">
          <label htmlFor="ai-cap" className="block text-sm font-medium text-fog-200">Monthly token limit (optional)</label>
          <input id="ai-cap" name="monthlyTokenCap" type="text" inputMode="numeric" defaultValue={summary?.monthlyTokenCap ?? ""} className={input} />
        </div>
        {state.error ? <p role="alert" className="text-sm text-rose-300">{state.error}</p> : null}
        <Button type="submit" disabled={pending}>{pending ? "Checking your key" : "Check and save"}</Button>
      </form>

      {summary ? (
        <form action={removeAiKey}>
          <Button type="submit" variant="outline">Remove key</Button>
        </form>
      ) : null}

      <section className="space-y-3">
        <h2 className="text-[15px] font-semibold tracking-[-0.01em]">Usage on your key</h2>
        <p className="text-sm tabular-nums text-fog-300">Tokens this month: {tokensThisMonth.toLocaleString("en-US")}</p>
        {runs.length === 0 ? (
          <p className="text-sm text-fog-400">No runs on your key yet.</p>
        ) : (
          <div className="overflow-x-auto rounded-2xl border border-ink-700 bg-ink-900"><table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-ink-700 text-xs text-fog-400">
                <th className="px-4 py-2.5 font-medium">Date</th>
                <th className="px-4 py-2.5 font-medium">Site</th>
                <th className="px-4 py-2.5 font-medium">Type</th>
                <th className="px-4 py-2.5 font-medium">Tokens</th>
                <th className="px-4 py-2.5 font-medium">Cost</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <tr key={r.runId} className="border-t border-ink-700/60 text-fog-200">
                  <td className="px-4 py-2.5 tabular-nums">{r.createdAt.toLocaleDateString("en-US", { dateStyle: "medium", timeZone: "UTC" })}</td>
                  <td className="px-4 py-2.5 tabular-nums">{r.siteDomain}</td>
                  <td className="px-4 py-2.5 tabular-nums">{RUN_TYPE_LABEL[r.type] ?? r.type}</td>
                  <td className="px-4 py-2.5 tabular-nums">{r.tokensUsed.toLocaleString("en-US")}</td>
                  <td className="px-4 py-2.5 tabular-nums">{cost(r.estimatedCostUsd)}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
      </section>
    </div>
  );
}
