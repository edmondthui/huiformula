import { Suspense } from "react";
import { AiPageContent } from "@/components/account/ai-page-content";

export default function AiKeyPage({ searchParams }: { searchParams: Promise<{ ai?: string | string[] }> }) {
  return (
    <main className="mx-auto w-full max-w-3xl flex-1 px-5 py-10 sm:py-14">
      <Suspense fallback={<p role="status" className="text-muted-foreground">Loading.</p>}>
        <AiPageContent searchParams={searchParams} />
      </Suspense>
    </main>
  );
}
