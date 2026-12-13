import { ChartLine, PenLine, ScanSearch, Send, Wrench, type LucideIcon } from "lucide-react";

const STEPS: { title: string; body: string; icon: LucideIcon }[] = [
  { title: "Audit", body: "Checks your pages for what stops Google showing them.", icon: ScanSearch },
  { title: "Fix", body: "Repairs what's broken, after you say OK.", icon: Wrench },
  { title: "Write", body: "Drafts articles about what your customers search for.", icon: PenLine },
  { title: "Publish", body: "Posts them to your site. WordPress first.", icon: Send },
  { title: "Measure", body: "Reads Google Search Console to see what moved.", icon: ChartLine },
];

/** The daily loop: a real sequence, so the steps are numbered, and the return path is drawn. */
export function HowItWorks() {
  return (
    <section aria-labelledby="how-heading" className="border-t bg-card">
      <div className="mx-auto w-full max-w-5xl px-5 py-16 sm:py-20">
        <h2 id="how-heading" className="font-heading text-3xl font-semibold tracking-tight sm:text-4xl">
          One loop, every day
        </h2>
        <p className="mt-3 max-w-xl text-muted-foreground">
          HUI repeats the same five steps daily, so your site keeps getting better without you having to remember it.
        </p>

        <div className="mt-12">
          <ol className="relative grid gap-8 border-l border-dashed border-foreground/25 pl-6 md:grid-cols-5 md:gap-4 md:border-l-0 md:pl-0">
            {STEPS.map(({ title, body, icon: Icon }, i) => (
              <li key={title} className="relative md:pr-2">
                <div className="flex items-center gap-3">
                  <span className="-ml-10 flex size-8 shrink-0 items-center justify-center rounded-full border bg-background font-heading text-sm font-semibold tabular-nums md:ml-0">
                    {i + 1}
                  </span>
                  <span aria-hidden className="hidden h-px flex-1 bg-foreground/20 md:block" />
                </div>
                <Icon aria-hidden className="mt-4 size-5 text-muted-foreground" strokeWidth={1.75} />
                <h3 className="mt-2 font-heading text-lg font-semibold">{title}</h3>
                <p className="mt-1 text-sm text-muted-foreground">{body}</p>
              </li>
            ))}
          </ol>

          {/* Return path from Measure back to Audit. Visual only; the sentence carries the meaning. */}
          <div className="mt-6 md:mt-8">
            <div aria-hidden className="mx-4 hidden h-6 rounded-b-2xl border-x border-b border-dashed border-foreground/25 md:block" />
            <p className="mt-3 text-sm font-medium md:text-center">Then it starts again tomorrow.</p>
          </div>
        </div>
      </div>
    </section>
  );
}
