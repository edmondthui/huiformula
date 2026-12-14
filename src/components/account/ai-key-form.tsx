"use client";

import { useActionState, useState } from "react";
import { removeAiKey, saveAiKey, type SaveAiKeyState } from "@/app/account/ai/actions";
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
const RUN_TYPE_LABEL: Partial<Record<string, string>> = { audit: "Full audit", proposal: "Proposed fixes" };

const FLASH: Record<string, { text: string; error?: boolean }> = {
  saved: { text: "Your AI key was checked and saved." },
  removed: { text: "Your AI key was removed." },
  invalid: { text: "Those settings were not valid, so nothing was saved.", error: true },
};

const UNTESTED = "This model hasn't been tested with HUI. Results may be less reliable.";
const input = "h-10 w-full rounded-lg border bg-background px-3 text-sm";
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
  const note = flash ? FLASH[flash] : undefined;

  return (
    <div className="space-y-8">
      {note ? (
        <p role={note.error ? "alert" : "status"} className="rounded-xl border bg-card px-5 py-3 text-sm">{note.text}</p>
      ) : null}

      <form action={action} className="space-y-4 rounded-xl border bg-card px-5 py-5">
        <div className="space-y-1">
          <label htmlFor="ai-provider" className="block text-sm font-medium">Provider</label>
          <select id="ai-provider" name="provider" value={provider} onChange={(e) => setProvider(e.target.value as ProviderId)} className={input}>
            {PROVIDERS.map((p) => (
              <option key={p.id} value={p.id}>{p.label}</option>
            ))}
          </select>
        </div>
        <div className="space-y-1">
          <label htmlFor="ai-model" className="block text-sm font-medium">Model</label>
          <input id="ai-model" name="model" type="text" required defaultValue={summary?.model ?? ""} autoComplete="off" className={input} />
          {summary && !summary.tested ? <p className="text-sm text-muted-foreground">{UNTESTED}</p> : null}
        </div>
        <div className="space-y-1">
          <label htmlFor="ai-writer" className="block text-sm font-medium">Writer model (optional)</label>
          <input id="ai-writer" name="writerModel" type="text" defaultValue={summary?.writerModel ?? ""} autoComplete="off" className={input} />
          {summary?.writerModel && !summary.writerTested ? <p className="text-sm text-muted-foreground">{UNTESTED}</p> : null}
        </div>
        {provider === "openai_compatible" ? (
          <div className="space-y-1">
            <label htmlFor="ai-base" className="block text-sm font-medium">Base URL</label>
            <input id="ai-base" name="baseUrl" type="url" required defaultValue={summary?.baseUrl ?? ""} autoComplete="off" className={input} />
          </div>
        ) : null}
        <div className="space-y-1">
          <label htmlFor="ai-key" className="block text-sm font-medium">API key</label>
          <input id="ai-key" name="apiKey" type="password" autoComplete="off" required={!summary} className={input} />
          {summary ? (
            <p className="text-sm text-muted-foreground">
              Current key: {summary.keyMask}. <span>Leave blank to keep your current key</span>
            </p>
          ) : null}
        </div>
        <div className="space-y-1">
          <label htmlFor="ai-cap" className="block text-sm font-medium">Monthly token limit (optional)</label>
          <input id="ai-cap" name="monthlyTokenCap" type="text" inputMode="numeric" defaultValue={summary?.monthlyTokenCap ?? ""} className={input} />
        </div>
        {state.error ? <p role="alert" className="text-sm">{state.error}</p> : null}
        <Button type="submit" disabled={pending}>{pending ? "Checking your key" : "Check and save"}</Button>
      </form>

      {summary ? (
        <form action={removeAiKey}>
          <Button type="submit" variant="outline">Remove key</Button>
        </form>
      ) : null}

      <section className="space-y-3">
        <h2 className="font-heading text-lg font-semibold">Usage on your key</h2>
        <p className="text-sm">Tokens this month: {tokensThisMonth.toLocaleString("en-US")}</p>
        {runs.length === 0 ? (
          <p className="text-sm text-muted-foreground">No runs on your key yet.</p>
        ) : (
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="text-muted-foreground">
                <th className="py-1 pr-3 font-medium">Date</th>
                <th className="py-1 pr-3 font-medium">Site</th>
                <th className="py-1 pr-3 font-medium">Type</th>
                <th className="py-1 pr-3 font-medium">Tokens</th>
                <th className="py-1 font-medium">Cost</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <tr key={r.runId} className="border-t">
                  <td className="py-1 pr-3">{r.createdAt.toLocaleDateString("en-US", { dateStyle: "medium", timeZone: "UTC" })}</td>
                  <td className="py-1 pr-3">{r.siteDomain}</td>
                  <td className="py-1 pr-3">{RUN_TYPE_LABEL[r.type] ?? r.type}</td>
                  <td className="py-1 pr-3">{r.tokensUsed.toLocaleString("en-US")}</td>
                  <td className="py-1">{cost(r.estimatedCostUsd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}
