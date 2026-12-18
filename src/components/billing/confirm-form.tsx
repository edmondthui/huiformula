"use client";

import { useId, useState } from "react";
import { useFormStatus } from "react-dom";
import { Button } from "@/components/ui/button";

function ConfirmButton({ label }: { label: string }) {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" size="sm" variant="outline" disabled={pending}>
      {label}
    </Button>
  );
}

/**
 * A control that asks before it posts (inline, no browser dialog): the first press shows
 * `question` with the same label as the confirm button and `keepLabel` to back out. Focus goes to
 * the safe choice when it opens and back to the control when it closes; Escape closes it.
 */
export function ConfirmForm({
  action,
  shopDomain,
  label,
  question,
  keepLabel,
  className,
}: {
  action: (formData: FormData) => Promise<void>;
  shopDomain: string;
  label: string;
  question: string;
  keepLabel: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [closed, setClosed] = useState(false);
  const questionId = useId();
  const close = () => {
    setOpen(false);
    setClosed(true);
  };
  if (!open) {
    return (
      <button type="button" autoFocus={closed} onClick={() => setOpen(true)} className={className}>
        {label}
      </button>
    );
  }
  return (
    <form
      action={action}
      role="group"
      aria-labelledby={questionId}
      onKeyDown={(e) => {
        if (e.key === "Escape") close();
      }}
      className="max-w-sm space-y-3 rounded-xl border border-ink-600 bg-ink-900 px-4 py-3 text-sm text-fog-200"
    >
      <input type="hidden" name="shop" value={shopDomain} />
      <p id={questionId}>{question}</p>
      <div className="flex flex-wrap gap-2">
        <ConfirmButton label={label} />
        <Button type="button" size="sm" variant="ghost" autoFocus onClick={close}>
          {keepLabel}
        </Button>
      </div>
    </form>
  );
}
