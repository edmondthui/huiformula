import { cn } from "cn";
import { INTENT_HINTS, INTENT_LABELS, type Intent } from "@/lib/topics/types";

/** One color per intent (the app's badge tones: info, neutral, warning, success), so the four read apart at a glance. */
export const INTENT_CLASS: Record<Intent, string> = {
  informational: "border-sky-400/25 bg-sky-400/10 text-sky-300",
  navigational: "border-ink-600 bg-ink-800 text-fog-300",
  commercial: "border-amber-400/25 bg-amber-400/10 text-amber-300",
  transactional: "border-emerald-400/25 bg-emerald-400/10 text-emerald-300",
};

/** The intent tag, read-only, with its hint as the hover title. */
export function IntentBadge({ intent, className }: { intent: Intent; className?: string }) {
  return (
    <span title={INTENT_HINTS[intent]} className={cn("inline-flex items-center whitespace-nowrap rounded-full border px-2.5 py-0.5 text-xs font-medium", INTENT_CLASS[intent], className)}>
      {INTENT_LABELS[intent]}
    </span>
  );
}
