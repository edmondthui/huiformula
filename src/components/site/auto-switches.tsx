"use client";

import { useActionState } from "react";
import { saveAutoTypes } from "@/app/(app)/sites/[siteId]/settings/actions";
import { Button } from "@/components/ui/button";
import { SWITCH } from "@/components/app/ui";
import { CHANGE_TYPE_LABEL, CHANGE_TYPES, NEVER_AUTO, type ChangeType } from "@/lib/queue/types";

export const AUTO_LINE =
  "When on, HUI applies these fixes without asking and lists them in your daily report. You can undo any of them.";
export const AUTO_NEEDS_CONNECTION = "Connect WordPress to let HUI apply fixes without asking.";
export const ALWAYS_ASKS = "Always asks you first";

/**
 * Settings → Automatic fixes: a switch per type the connection can apply (all off until the
 * owner turns one on); the always-ask types are listed without a switch. `capabilities` is
 * empty for a manual or broken connection.
 */
export function AutoSwitches({ siteId, capabilities, autoTypes }: { siteId: string; capabilities: ChangeType[]; autoTypes: ChangeType[] }) {
  const [, action, pending] = useActionState(async (_prev: null, formData: FormData) => {
    await saveAutoTypes(siteId, formData.getAll("type").filter((v): v is string => typeof v === "string"));
    return null;
  }, null);

  const switchable = CHANGE_TYPES.filter((t) => capabilities.includes(t) && !NEVER_AUTO.includes(t));
  const alwaysAsks = CHANGE_TYPES.filter((t) => capabilities.includes(t) && NEVER_AUTO.includes(t));

  if (switchable.length === 0) {
    return <p className="rounded-2xl border border-dashed border-ink-600 px-5 py-5 text-sm text-fog-400">{AUTO_NEEDS_CONNECTION}</p>;
  }

  return (
    <div className="space-y-5 rounded-2xl border border-ink-700 bg-ink-900 px-5 py-5">
      <p className="text-sm text-fog-300">{AUTO_LINE}</p>
      <form action={action} className="space-y-4">
        <fieldset className="divide-y divide-ink-700/70 rounded-xl border border-ink-700">
          <legend className="sr-only">Automatic fixes</legend>
          {switchable.map((t) => (
            <label key={t} className="flex cursor-pointer items-center justify-between gap-3 px-4 py-2.5 text-sm text-fog-100">
              {CHANGE_TYPE_LABEL[t]}
              <input type="checkbox" role="switch" name="type" value={t} defaultChecked={autoTypes.includes(t)} className={SWITCH} />
            </label>
          ))}
        </fieldset>
        <Button type="submit" size="nav" disabled={pending}>{pending ? "Saving" : "Save automatic fixes"}</Button>
      </form>
      {alwaysAsks.length > 0 ? (
        <div className="space-y-1">
          <h3 className="text-xs font-medium text-fog-400">{ALWAYS_ASKS}</h3>
          <ul aria-label={ALWAYS_ASKS} className="flex flex-wrap gap-1.5 text-xs text-fog-300 [&_li]:rounded-full [&_li]:border [&_li]:border-ink-600 [&_li]:px-2.5 [&_li]:py-0.5">
            {alwaysAsks.map((t) => (
              <li key={t}>{CHANGE_TYPE_LABEL[t]}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
