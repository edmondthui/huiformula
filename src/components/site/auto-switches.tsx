"use client";

import { useActionState } from "react";
import { saveAutoTypes } from "@/app/sites/[siteId]/settings/actions";
import { Button } from "@/components/ui/button";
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
    return <p className="rounded-xl border bg-card px-5 py-4 text-sm text-muted-foreground">{AUTO_NEEDS_CONNECTION}</p>;
  }

  return (
    <div className="space-y-4 rounded-xl border bg-card px-5 py-5">
      <p className="text-sm">{AUTO_LINE}</p>
      <form action={action} className="space-y-4">
        <fieldset className="space-y-2">
          <legend className="sr-only">Automatic fixes</legend>
          {switchable.map((t) => (
            <label key={t} className="flex items-center gap-3 text-sm">
              <input type="checkbox" role="switch" name="type" value={t} defaultChecked={autoTypes.includes(t)} className="size-4" />
              {CHANGE_TYPE_LABEL[t]}
            </label>
          ))}
        </fieldset>
        <Button type="submit" disabled={pending}>{pending ? "Saving" : "Save automatic fixes"}</Button>
      </form>
      {alwaysAsks.length > 0 ? (
        <div className="space-y-1">
          <h3 className="text-sm font-medium">{ALWAYS_ASKS}</h3>
          <ul aria-label={ALWAYS_ASKS} className="list-disc pl-5 text-sm text-muted-foreground">
            {alwaysAsks.map((t) => (
              <li key={t}>{CHANGE_TYPE_LABEL[t]}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
