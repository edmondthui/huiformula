import Link from "next/link";
import { HOUSE_KEY_COPY } from "@/components/app/house-key-notice";
import type { CredentialSummary } from "@/lib/ai/credentials";
import type { ProviderId } from "@/lib/ai/providers";

const PROVIDER_LABEL: Record<ProviderId, string> = {
  anthropic: "Anthropic",
  google: "Google",
  openai: "OpenAI",
  openai_compatible: "OpenAI-compatible",
};

export const NO_KEY = "No AI key yet";

/** Settings → AI key: the account's key in brief (masked), with a link to change it. */
export function AiKeySummary({ summary, houseKey = false }: { summary: Pick<CredentialSummary, "provider" | "model" | "keyMask"> | null; houseKey?: boolean }) {
  if (!summary && houseKey) {
    return (
      <div className="space-y-2 rounded-2xl border border-ink-700 bg-ink-900 px-5 py-4 text-sm text-fog-200">
        <p>{HOUSE_KEY_COPY}</p>
        <Link href="/account/ai" className="font-medium text-accent-400 underline-offset-4 hover:underline">Add your AI key</Link>
      </div>
    );
  }
  if (!summary) {
    return (
      <div className="space-y-2 rounded-2xl border border-ink-700 bg-ink-900 px-5 py-4 text-sm text-fog-200">
        <p>{NO_KEY}</p>
        <Link href="/account/ai" className="font-medium text-accent-400 underline-offset-4 hover:underline">Add your AI key</Link>
      </div>
    );
  }
  return (
    <div className="space-y-3 rounded-2xl border border-ink-700 bg-ink-900 px-5 py-4">
      <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm [&_dd]:text-fog-100">
        <dt className="text-fog-400">Provider</dt>
        <dd>{PROVIDER_LABEL[summary.provider]}</dd>
        <dt className="text-fog-400">Model</dt>
        <dd>{summary.model}</dd>
        <dt className="text-fog-400">Key</dt>
        <dd className="font-mono">{summary.keyMask}</dd>
      </dl>
      <Link href="/account/ai" className="text-sm font-medium text-accent-400 underline-offset-4 hover:underline">Change</Link>
    </div>
  );
}
