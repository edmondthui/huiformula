import type { ReactNode } from "react";
import { PageHeader } from "@/components/ui/section-heading";
import { PAGE_PAD } from "@/components/ui/page-spacing";

/** `updated`: the page's own "Last updated" date, e.g. "December 16, 2026". */
export function LegalPage({ title, updated, children }: { title: string; updated: string; children: ReactNode }) {
  return (
    <main className={`mx-auto w-full max-w-3xl flex-1 ${PAGE_PAD}`}>
      <PageHeader eyebrow="Legal" title={title}>
        <p className="text-sm text-fog-500">Last updated: {updated}</p>
      </PageHeader>
      <div className="mt-10 space-y-4 text-[15px] leading-relaxed text-fog-300 [&_a]:text-fog-100 [&_a]:underline [&_a]:decoration-accent-500/40 [&_a]:underline-offset-4 [&_a:hover]:text-accent-400 [&_h2]:mt-12 [&_h2]:text-xl [&_h2]:font-semibold [&_strong]:text-fog-100 [&_ul]:list-disc [&_ul]:space-y-2 [&_ul]:pl-6 [&_li]:marker:text-accent-500">
        {children}
      </div>
    </main>
  );
}
