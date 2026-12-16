"use client";

import { useActionState, useState } from "react";
import { removeSite, type RemoveSiteState } from "@/app/(app)/sites/[siteId]/settings/actions";
import { INPUT } from "@/components/app/ui";
import { Button } from "@/components/ui/button";

/** Settings → Remove site: type the domain, then remove. */
export function RemoveSiteForm({ siteId, domain }: { siteId: string; domain: string }) {
  const [state, action, pending] = useActionState<RemoveSiteState, FormData>(removeSite.bind(null, siteId), {});
  const [typed, setTyped] = useState("");
  const matches = typed.trim().toLowerCase() === domain.toLowerCase();
  return (
    <form action={action} className="space-y-3">
      <label htmlFor="confirm-remove-site" className="block text-sm text-fog-300">
        Type <span className="font-mono font-semibold text-fog-100">{domain}</span> to confirm
      </label>
      <input
        id="confirm-remove-site"
        name="confirm"
        autoComplete="off"
        spellCheck={false}
        value={typed}
        onChange={(e) => setTyped(e.target.value)}
        className={`${INPUT} w-full max-w-xs`}
      />
      {state.error ? (
        <p role="alert" className="text-sm text-destructive">
          {state.error}
        </p>
      ) : null}
      <Button type="submit" variant="destructive" disabled={!matches || pending}>
        {pending ? "Removing…" : "Remove this site"}
      </Button>
    </form>
  );
}
