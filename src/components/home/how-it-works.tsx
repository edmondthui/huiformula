import { ChartLine, CircleCheck, PenLine, RotateCcw, ScanSearch, Send, Wrench, type LucideIcon } from "lucide-react";
import { cn } from "cn";
import { Reveal } from "@/components/reveal";
import { Section, SectionHeading } from "@/components/ui/section-heading";
import { TimelineRail } from "./timeline-rail";

const STEPS: { title: string; body: string; icon: LucideIcon; when: string; chips: string[] }[] = [
  {
    title: "Audit",
    body: "Checks your pages, and how fast they load, for what stops Google showing them. It says plainly when something can't be measured.",
    icon: ScanSearch,
    when: "Every day",
    chips: ["Technical", "On-page", "Content", "Speed"],
  },
  {
    title: "Fix",
    body: "Repairs what's broken, after you say OK. Each change is shown to you before it goes live.",
    icon: Wrench,
    when: "After your OK",
    chips: ["Meta tags", "Structured data", "Headings"],
  },
  {
    title: "Write",
    body: "Interviews you about your business, then drafts articles on the questions your customers type into Google, built on your own experience. A last edit pass rewrites anything that sounds like AI.",
    icon: PenLine,
    when: "Daily drafts",
    chips: ["Interview", "Search questions", "Your voice", "Sounds like you"],
  },
  {
    title: "Publish",
    body: "Posts the approved articles to your site. WordPress first, with more platforms to follow.",
    icon: Send,
    when: "When approved",
    chips: ["WordPress"],
  },
  {
    title: "Measure",
    body: "Reads Google Search Console to see what moved, and feeds that into tomorrow's audit.",
    icon: ChartLine,
    when: "Every day",
    chips: ["Clicks", "Impressions", "Positions"],
  },
];

/** The daily loop as a vertical, alternating timeline (design.md §4.4). */
export function HowItWorks() {
  return (
    <Section id="how" aria-labelledby="how-heading">
      <SectionHeading
        id="how-heading"
        align="center"
        eyebrow="How it works"
        title="One loop, every day"
        intro="HUI repeats the same five steps daily, so your site keeps getting better without you having to remember it."
      />
      <ol className="relative mt-16 flex flex-col gap-8">
        <TimelineRail />
        {STEPS.map(({ title, body, icon: Icon, when, chips }, i) => {
          const left = i % 2 === 0;
          return (
            <Reveal as="li" key={title} y={28} className="relative pl-16 md:grid md:grid-cols-2 md:gap-12 md:pl-0">
              <span aria-hidden className="absolute left-0 top-1 flex size-14 items-center justify-center md:left-1/2 md:-translate-x-1/2">
                <span className="absolute inset-0 rounded-full bg-accent-500/10 blur-md" />
                <span className="glass-strong relative flex size-11 items-center justify-center rounded-full text-accent-400">
                  <Icon className="size-[18px]" strokeWidth={1.75} />
                </span>
              </span>
              <div className={cn(left ? "md:col-start-1 md:pr-14 md:text-right" : "md:col-start-2 md:pl-14")}>
                <div className={cn("flex items-center gap-3", left && "md:justify-end")}>
                  <span className="font-mono text-xs text-accent-500">{String(i + 1).padStart(2, "0")}</span>
                  <span className="rounded-full border border-ink-600 px-2.5 py-0.5 text-[11px] text-fog-500">{when}</span>
                </div>
                <h3 className="mt-3 text-xl font-semibold text-fog-100">{title}</h3>
                <p className="mt-2.5 text-sm leading-relaxed text-fog-400">{body}</p>
                <ul className={cn("mt-4 flex flex-wrap gap-1.5", left && "md:justify-end")}>
                  {chips.map((c) => (
                    <li key={c} className="inline-flex items-center gap-1.5 rounded-full border border-ink-600/80 bg-ink-800/50 px-2.5 py-1 text-[11px] text-fog-400">
                      <CircleCheck aria-hidden className="size-3 text-accent-500" />
                      {c}
                    </li>
                  ))}
                </ul>
              </div>
            </Reveal>
          );
        })}
      </ol>
      <Reveal className="mt-10 flex justify-center">
        <p className="glass inline-flex items-center gap-2 rounded-full px-4 py-2 text-sm font-medium text-fog-200">
          <RotateCcw aria-hidden className="size-4 text-accent-400" />
          Then it starts again tomorrow.
        </p>
      </Reveal>
    </Section>
  );
}
