import Link from "next/link";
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
export function AiKeySummary({ summary }: { summary: Pick<CredentialSummary, "provider" | "model" | "keyMask"> | null }) {
  if (!summary) {
    return (
      <div className="space-y-2 rounded-xl border bg-card px-5 py-4 text-sm">
        <p>{NO_KEY}</p>
        <Link href="/account/ai" className="underline underline-offset-4">Add your AI key</Link>
      </div>
    );
  }
  return (
    <div className="space-y-2 rounded-xl border bg-card px-5 py-4">
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-muted-foreground">Provider</dt>
        <dd>{PROVIDER_LABEL[summary.provider]}</dd>
        <dt className="text-muted-foreground">Model</dt>
        <dd>{summary.model}</dd>
        <dt className="text-muted-foreground">Key</dt>
        <dd>{summary.keyMask}</dd>
      </dl>
      <Link href="/account/ai" className="text-sm underline underline-offset-4">Change</Link>
    </div>
  );
}
