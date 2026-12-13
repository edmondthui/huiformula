import { Suspense } from "react";
import { StartAudit } from "@/components/start-audit";

export default function Page() {
  return (
    <Suspense>
      <StartAudit />
    </Suspense>
  );
}
