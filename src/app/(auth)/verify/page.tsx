import { Suspense } from "react";
import { VerifyPanel } from "@/components/verify-panel";

export default function Page() {
  return (
    <Suspense>
      <VerifyPanel />
    </Suspense>
  );
}
