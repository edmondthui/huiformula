import { Suspense } from "react";
import { AccountContent } from "@/components/account/account-content";
import { APP_PAD } from "@/components/app/ui";

export default function AccountPage() {
  return (
    <main className={`mx-auto w-full max-w-3xl flex-1 ${APP_PAD}`}>
      <Suspense fallback={<p role="status" className="text-sm text-fog-400">Loading.</p>}>
        <AccountContent />
      </Suspense>
    </main>
  );
}
