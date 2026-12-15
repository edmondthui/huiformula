"use client";

import { useFormStatus } from "react-dom";
import { Button } from "@/components/ui/button";

function Submit() {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" size="sm" variant="outline" disabled={pending} aria-busy={pending}>
      {pending ? (
        <>
          <Spinner /> Starting
        </>
      ) : (
        "Run now"
      )}
    </Button>
  );
}

/** "Run now" for today's daily check. Shows "Starting" with a spinner from the click until the server answers. */
export function RunNowButton({ action }: { action: () => Promise<void> }) {
  return (
    <form action={action}>
      <Submit />
    </form>
  );
}

export function Spinner() {
  return <span aria-hidden className="inline-block size-3.5 animate-spin rounded-full border-2 border-current border-r-transparent" />;
}
