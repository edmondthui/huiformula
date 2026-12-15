import { Suspense } from "react";
import { AiPageContent } from "@/components/account/ai-page-content";
import { APP_PAD } from "@/components/app/ui";

export default function AiKeyPage({ searchParams }: { searchParams: Promise<{ ai?: string | string[] }> }) {
  return (
    <main className={`mx-auto w-full max-w-3xl flex-1 ${APP_PAD}`}>
      <Suspense fallback={<p role="status" className="text-sm text-fog-400">Loading.</p>}>
        <AiPageContent searchParams={searchParams} />
      </Suspense>
    </main>
  );
}
