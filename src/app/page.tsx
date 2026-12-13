import { Suspense } from "react";
import { UrlForm } from "@/components/url-form";
import { UrlFormFromQuery } from "@/components/url-form-from-query";

const CHECKS = [
  ["Crawlability and indexing", "Can Google reach and index your pages?"],
  ["Content and on-page", "Titles, descriptions, headings, and how useful the writing is."],
  ["Speed", "Real Core Web Vitals from Google, when available."],
  ["Structured data", "Markup that earns rich results."],
  ["AI readiness", "Whether ChatGPT and friends can quote you."],
];

export default function Home() {
  return (
    <main className="flex-1">
      <section className="mx-auto grid w-full max-w-5xl gap-12 px-5 pb-16 pt-16 sm:pt-24 lg:grid-cols-[1.1fr_0.9fr] lg:items-center">
        <div>
          <h1 className="font-heading text-4xl font-semibold leading-[1.05] tracking-tight sm:text-6xl">
            HUI audits your site&apos;s SEO. Free.
          </h1>
          <p className="mt-5 max-w-lg text-lg text-muted-foreground">
            Paste your address. In a few minutes you get a score, what is broken, and the order to fix it in. If HUI could not
            measure something, it says so instead of guessing.
          </p>
          <div className="mt-8">
            <Suspense fallback={<UrlForm />}>
              <UrlFormFromQuery />
            </Suspense>
            <p className="mt-3 text-sm text-muted-foreground">One free audit per site. You will confirm your email first.</p>
          </div>
        </div>

        <div aria-hidden className="rounded-3xl border bg-card p-6 shadow-sm">
          <div className="flex items-center gap-5">
            <div className="relative size-24 shrink-0">
              <svg viewBox="0 0 120 120" className="size-full -rotate-90">
                <circle cx="60" cy="60" r="52" fill="none" stroke="var(--muted)" strokeWidth="10" />
                <circle cx="60" cy="60" r="52" fill="none" stroke="oklch(0.66 0.16 110)" strokeWidth="10" strokeLinecap="round" strokeDasharray="226 327" />
              </svg>
              <span className="absolute inset-0 flex items-center justify-center font-heading text-3xl font-semibold">69</span>
            </div>
            <div>
              <p className="font-medium">Example report</p>
              <span className="mt-1 inline-block rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-medium text-amber-900">Partial</span>
            </div>
          </div>
          <ul className="mt-6 space-y-2.5 text-sm">
            {[["Technical", "84"], ["On-page", "71"], ["Content", "66"], ["Speed", null]].map(([name, v]) => (
              <li key={name} className="flex items-center justify-between border-b pb-2 last:border-0">
                <span>{name}</span>
                {v ? <span className="tabular-nums font-medium">{v}</span> : <span className="italic text-muted-foreground">Not measured</span>}
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section className="border-t bg-card">
        <div className="mx-auto w-full max-w-5xl px-5 py-14">
          <h2 className="font-heading text-2xl font-semibold">What HUI checks</h2>
          <ul className="mt-6 grid gap-x-10 gap-y-5 sm:grid-cols-2">
            {CHECKS.map(([title, body]) => (
              <li key={title}>
                <p className="font-medium">{title}</p>
                <p className="text-sm text-muted-foreground">{body}</p>
              </li>
            ))}
          </ul>
        </div>
      </section>
    </main>
  );
}
