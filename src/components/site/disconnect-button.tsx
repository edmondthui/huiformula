"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ui/button";

export function DisconnectButton({ siteId }: { siteId: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  async function disconnect() {
    setBusy(true);
    setFailed(false);
    try {
      const res = await fetch("/api/gsc/disconnect", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ siteId }),
      });
      if (!res.ok) throw new Error("failed");
      router.replace(`/sites/${siteId}`);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div>
      <Button type="button" variant="outline" size="sm" onClick={disconnect} disabled={busy}>
        {busy ? "Disconnecting" : "Disconnect"}
      </Button>
      {failed ? <p role="alert" className="mt-1 text-xs text-destructive">Could not disconnect. Try again.</p> : null}
    </div>
  );
}
