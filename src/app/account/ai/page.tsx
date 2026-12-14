import { Suspense } from "react";
import { AiPageContent } from "@/components/account/ai-page-content";
import { PAGE_PAD } from "@/components/ui/page-spacing";

export default function AiKeyPage({ searchParams }: { searchParams: Promise<{ ai?: string | string[] }> }) {
  return (
    <main className={`mx-auto w-full max-w-3xl flex-1 ${PAGE_PAD}`}>
      <Suspense fallback={<p role="status" className="text-muted-foreground">Loading.</p>}>
        <AiPageContent searchParams={searchParams} />
      </Suspense>
    </main>
  );
}
