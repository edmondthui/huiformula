"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

const REFRESH_MS = 3_000;
const GIVE_UP_MS = 60_000;

/**
 * Shown on /billing/success until the webhook has mirrored the subscription. Re-renders the
 * server page every 3 s (it re-reads the mirror) for up to 60 s, then stops and reassures.
 */
export function ConfirmingPayment() {
  const router = useRouter();
  const [slow, setSlow] = useState(false);

  useEffect(() => {
    if (slow) return;
    const started = Date.now();
    const timer = setInterval(() => {
      router.refresh();
      if (Date.now() - started >= GIVE_UP_MS) {
        clearInterval(timer);
        setSlow(true);
      }
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [router, slow]);

  return (
    <div role="status" aria-live="polite">
      <h1 className="font-heading text-2xl font-semibold">Confirming your payment…</h1>
      {slow ? (
        <p className="mt-2 text-sm text-muted-foreground">
          This is taking longer than usual. Your payment is safe; refresh in a minute or email hello@huiformula.com.
        </p>
      ) : (
        <p className="mt-2 text-sm text-muted-foreground">This usually takes a few seconds.</p>
      )}
    </div>
  );
}
