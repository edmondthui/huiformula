"use client";

import { useActionState, useState } from "react";
import { INPUT } from "@/components/app/ui";
import { Button } from "@/components/ui/button";
import { deleteMyAccount, type DeleteAccountState } from "./actions";

const WORD = "DELETE";

export function DeleteAccountForm() {
  const [state, action, pending] = useActionState<DeleteAccountState, FormData>(deleteMyAccount, {});
  const [typed, setTyped] = useState("");
  return (
    <form action={action} className="space-y-3">
      <label htmlFor="confirm-delete" className="block text-sm text-fog-300">
        Type <span className="font-mono font-semibold text-fog-100">{WORD}</span> to confirm
      </label>
      <input
        id="confirm-delete"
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
      <Button type="submit" variant="destructive" disabled={typed !== WORD || pending}>
        {pending ? "Deleting…" : "Delete my account"}
      </Button>
    </form>
  );
}
