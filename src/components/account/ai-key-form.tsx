"use client";

import { useActionState, useState } from "react";
import { removeAiKey, saveAiKey, type SaveAiKeyState } from "@/app/(app)/account/ai/actions";
import { SWITCH } from "@/components/app/ui";
import { Button } from "@/components/ui/button";
import type { CredentialSummary, KeyRun } from "@/lib/ai/credentials";
import { isListedModel, MODEL_OPTIONS } from "@/lib/ai/model-options";
import { modelTiers } from "@/lib/ai/model-tiers";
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
const QUICK_START = { provider: "google" as ProviderId, model: "gemini-3.5-flash-lite", url: "https://aistudio.google.com/apikey" };

const UNTESTED = "This model hasn't been tested with HUI. Results may be less reliable.";
const input = "h-10 w-full rounded-lg border border-ink-600 bg-ink-950 px-3 text-sm text-fog-100 outline-none transition-[border-color] duration-150 hover:border-ink-500 focus-visible:border-accent-500/60";
const initial: SaveAiKeyState = {};

const OTHER = "__other__";

/** A model dropdown for the provider, with "Other model…" to type any name. Posts the choice as `name`. */
function ModelPicker({ id, label, name, provider, value, onChange, optional, children }: {
  id: string;
  label: string;
  name: string;
  provider: ProviderId;
  value: string;
  onChange: (model: string) => void;
  optional?: boolean;
  children?: React.ReactNode;
}) {
  const [custom, setCustom] = useState(false);
  const list = MODEL_OPTIONS[provider];
  const labelEl = <label htmlFor={id} className="block text-sm font-medium text-fog-200">{label}</label>;
  if (list.length === 0) {
    return (
      <div className="space-y-1.5">
        {labelEl}
        <input id={id} name={name} type="text" required={!optional} value={value} onChange={(e) => onChange(e.target.value)} autoComplete="off" className={input} />
        {children}
      </div>
    );
  }
  const other = !isListedModel(provider, value) && (custom || value !== "");
  return (
    <div className="space-y-1.5">
      {labelEl}
      <select
        id={id}
        value={other ? OTHER : value}
        onChange={(e) => {
          const v = e.target.value;
          setCustom(v === OTHER);
          onChange(v === OTHER ? "" : v);
        }}
        className={input}
      >
        {optional ? <option value="">Same as main model</option> : null}
        {list.map((m) => (
          <option key={m.id} value={m.id}>{m.label}</option>
        ))}
        <option value={OTHER}>Other model…</option>
      </select>
      {other ? (
        <input aria-label={`${label} name`} type="text" required value={value} onChange={(e) => onChange(e.target.value)} autoComplete="off" placeholder="Exact model name from your provider" className={input} />
      ) : null}
      <input type="hidden" name={name} value={value} />
      {children}
    </div>
  );
}

const modelLabel = (provider: ProviderId, id: string) => MODEL_OPTIONS[provider].find((m) => m.id === id)?.label ?? id;

/** "Optimize models automatically": a switch, and what HUI will use for each kind of work. */
function AutoModels({ provider, on, onChange }: { provider: ProviderId; on: boolean; onChange: (on: boolean) => void }) {
  const tiers = modelTiers(provider);
  return (
    <div className="space-y-2 rounded-xl border border-ink-700 bg-ink-950/60 px-4 py-3">
      <label className="flex items-start gap-3">
        <input
          type="checkbox"
          role="switch"
          name="autoModels"
          checked={on && tiers !== null}
          disabled={!tiers}
          onChange={(e) => onChange(e.target.checked)}
          className={SWITCH}
        />
        <span className="space-y-1">
          <span className="block text-sm font-medium text-fog-200">Optimize models automatically</span>
          <span className="block text-sm text-fog-400">
            {tiers
              ? "HUI uses a fast, low-cost model for routine work and a stronger model for important work, so you spend less without weaker writing."
              : "Not available for OpenAI-compatible providers: choose your models below."}
          </span>
        </span>
      </label>
      {tiers && on ? (
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 pl-12 text-sm">
          <dt className="text-fog-400">Routine work</dt>
          <dd className="text-fog-100">{modelLabel(provider, tiers.efficient)} <span className="text-fog-500">(audits, topic ideas, titles, descriptions, alt text)</span></dd>
          <dt className="text-fog-400">Important work</dt>
          <dd className="text-fog-100">{modelLabel(provider, tiers.strong)} <span className="text-fog-500">(articles, your writing voice, interviews, rewrites, FAQs)</span></dd>
        </dl>
      ) : null}
    </div>
  );
}

function firstModel(provider: ProviderId): string {
  return MODEL_OPTIONS[provider][0]?.id ?? "";
}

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
  const [model, setModel] = useState(summary?.model ?? firstModel(summary?.provider ?? "anthropic"));
  const [writer, setWriter] = useState(summary?.writerModel ?? "");
  const [auto, setAuto] = useState(summary?.autoModels ?? false);
  const autoOn = auto && modelTiers(provider) !== null;
  const pickProvider = (p: ProviderId, m = firstModel(p)) => {
    setProvider(p);
    setModel(m);
    setWriter("");
  };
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
          <Button type="button" variant="outline" onClick={() => pickProvider(QUICK_START.provider, QUICK_START.model)}>Use Google settings</Button>
        </section>
      )}

      <form action={action} className="space-y-5 rounded-2xl border border-ink-700 bg-ink-900 px-5 py-5">
        <div className="space-y-1.5">
          <label htmlFor="ai-provider" className="block text-sm font-medium text-fog-200">Provider</label>
          <select id="ai-provider" name="provider" value={provider} onChange={(e) => pickProvider(e.target.value as ProviderId)} className={input}>
            {PROVIDERS.map((p) => (
              <option key={p.id} value={p.id}>{p.label}</option>
            ))}
          </select>
        </div>
        <AutoModels provider={provider} on={auto} onChange={setAuto} />
        {autoOn ? null : (
          <>
            <ModelPicker id="ai-model" label="Model" name="model" provider={provider} value={model} onChange={setModel}>
              {summary && !summary.tested && model === summary.model ? <p className="text-sm text-fog-400">{UNTESTED}</p> : null}
            </ModelPicker>
            <ModelPicker id="ai-writer" label="Writer model (optional)" name="writerModel" provider={provider} value={writer} onChange={setWriter} optional>
              {summary?.writerModel && !summary.writerTested && writer === summary.writerModel ? <p className="text-sm text-fog-400">{UNTESTED}</p> : null}
            </ModelPicker>
          </>
        )}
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
