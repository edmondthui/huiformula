import type { Metadata } from "next";
import Image from "next/image";
import { AuditCta } from "@/components/home/audit-cta";
import { Eyebrow } from "@/components/ui/eyebrow";
import { PAGE_PAD } from "@/components/ui/page-spacing";

export const metadata: Metadata = {
  title: "Case study: MyStateLLC | HUI",
  description:
    "How an LLC guide site went from 721 to 1,217 clicks from Google in 28 days after removing 1,599 thin pages. Numbers from Search Console.",
};

/**
 * Figures: Google Search Console (https://www.mystatellc.com/), pulled 2026-12-14. The site launched
 * 2026-05-26, the daily loop was added 2026-09-12, and the index prune shipped 2026-11-04.
 * Keep every number here traceable to Search Console.
 */
const weeklyClicks: { week: string; clicks: number; after?: boolean; partial?: boolean }[] = [
  { week: "Aug 3", clicks: 158 },
  { week: "Aug 10", clicks: 143 },
  { week: "Aug 17", clicks: 200 },
  { week: "Aug 24", clicks: 187 },
  { week: "Aug 31", clicks: 198 },
  { week: "Sep 7", clicks: 242 },
  { week: "Sep 14", clicks: 199 },
  { week: "Sep 21", clicks: 190 },
  { week: "Sep 28", clicks: 195 },
  { week: "Oct 5", clicks: 172 },
  { week: "Oct 12", clicks: 168 },
  { week: "Oct 19", clicks: 193 },
  { week: "Oct 26", clicks: 167 },
  { week: "Nov 2", clicks: 198, after: true },
  { week: "Nov 9", clicks: 189, after: true },
  { week: "Nov 16", clicks: 307, after: true },
  { week: "Nov 23", clicks: 245, after: true },
  { week: "Nov 30", clicks: 371, after: true },
  { week: "Dec 7", clicks: 311, after: true, partial: true },
];

const rows: { label: string; launch: string; before: string; after: string }[] = [
  { label: "Clicks from Google", launch: "150", before: "721", after: "1,217" },
  { label: "Times shown in Google", launch: "8,986", before: "193,752", after: "399,489" },
  { label: "Searches with a first-page average position", launch: "25", before: "1,970", after: "5,245" },
  { label: "Pages that got at least one click", launch: "129", before: "508", after: "647" },
];

export default function MyStateLlcCaseStudy() {
  const max = Math.max(...weeklyClicks.map((w) => w.clicks));
  return (
    <main className={`mx-auto w-full max-w-3xl flex-1 ${PAGE_PAD}`}>
      <div className="flex flex-wrap items-center gap-3">
        <Eyebrow>Case study</Eyebrow>
        <span className="rounded-full bg-fog-100 px-3 py-1.5">
          <Image src="/proof/mystatellc-logo.png" alt="MyStateLLC logo" width={400} height={130} className="h-6 w-auto rounded" />
        </span>
      </div>
      <h1 className="mt-6 text-4xl font-semibold leading-[1.08] tracking-[-0.035em] sm:text-5xl">
        MyStateLLC: 69% more clicks from Google after removing 1,599 pages
      </h1>
      <p className="mt-6 rounded-2xl border border-accent-500/20 bg-accent-500/[0.06] p-4 text-sm leading-relaxed text-fog-300">
        Disclosure: MyStateLLC is owned by HUI&apos;s founder. It runs the same daily loop HUI runs for customers. Every number below
        comes from the site&apos;s own Google Search Console.
      </p>

      <div className="mt-10 space-y-4 leading-relaxed [&_h2]:mt-12 [&_h2]:font-heading [&_h2]:text-2xl [&_h2]:font-semibold [&_ul]:list-disc [&_ul]:space-y-2 [&_ul]:pl-6">
        <h2>The site</h2>
        <p>
          MyStateLLC is a free guide to starting and running an LLC in each US state: filing fees, annual report deadlines, comparisons
          and calculators. It launched on a new domain on May 26, 2026, and grew to thousands of pages, many of them generated from
          state data. By October, Google showed it about 190,000 times a month, but clicks had sat near 190 a week since August, and
          most pages earned none.
        </p>

        <h2>What was done</h2>
        <p>The daily loop was added in September. On November 4 it acted on what the numbers had been saying:</p>
        <ul>
          <li>
            <strong>Removed thin pages from the index.</strong> 1,599 generated pages that had never earned a click were set to noindex
            and taken out of the sitemaps, so Google spends its attention on the pages that answer a real question.
          </li>
          <li>
            <strong>Rebuilt internal links.</strong> Hub pages now link every page beneath them, each page links back to its hub and to
            three to five related pages, and no link points at a removed page.
          </li>
          <li>
            <strong>Fixed what the audit found.</strong> Search snippets, structured data, mobile layout of wide tables, and pages whose
            facts needed checking against state sources.
          </li>
          <li>
            <strong>Measured every day.</strong> Rankings and Search Console were checked daily, and a second, smaller prune followed on
            December 2.
          </li>
        </ul>

        <h2>Clicks from Google, by week</h2>
        <figure>
          <div
            className="flex h-56 items-end gap-1 border-b sm:gap-1.5"
            role="img"
            aria-label="Weekly clicks from Google in 2026. Between 143 and 242 a week from August to early November, then 307, 245, 371 and 311 in the weeks after the cleanup."
          >
            {weeklyClicks.map((w) => (
              <div key={w.week} className="flex h-full flex-1 flex-col items-center justify-end gap-1">
                <span className="text-[10px] tabular-nums text-muted-foreground">{w.clicks}</span>
                <div
                  className={`w-full rounded-t ${w.after ? "bg-gradient-to-t from-accent-600 to-accent-400" : "bg-ink-500"} ${w.partial ? "opacity-80" : ""}`}
                  style={{ height: `${(w.clicks / max) * 85}%` }}
                />
              </div>
            ))}
          </div>
          <div className="mt-2 flex gap-1 sm:gap-1.5">
            {weeklyClicks.map((w, i) => (
              <span key={w.week} className="flex-1 text-center text-[10px] text-muted-foreground">
                {i % 2 === 0 ? w.week : ""}
              </span>
            ))}
          </div>
          <figcaption className="mt-3 text-sm text-muted-foreground">
            Google Search Console, 2026, weeks starting Monday. The cleanup shipped November 4. The last week covers December 7 to 12 only.
          </figcaption>
        </figure>

        <h2>Search results</h2>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <caption className="mb-3 text-left text-sm text-muted-foreground">
              Google Search Console, 28 days each. First month: Jun 1 – Jun 28, 2026. Before: Oct 7 – Nov 3, 2026. After: Nov 13 – Dec 10, 2026.
            </caption>
            <thead>
              <tr className="border-b">
                <th scope="col" className="py-2 pr-4 font-medium">Metric</th>
                <th scope="col" className="py-2 pr-4 text-right font-medium">First month</th>
                <th scope="col" className="py-2 pr-4 text-right font-medium">Before</th>
                <th scope="col" className="py-2 text-right font-medium">After</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.label} className="border-b last:border-0">
                  <th scope="row" className="py-2 pr-4 font-normal">{r.label}</th>
                  <td className="py-2 pr-4 text-right tabular-nums text-muted-foreground">{r.launch}</td>
                  <td className="py-2 pr-4 text-right tabular-nums text-muted-foreground">{r.before}</td>
                  <td className="py-2 text-right font-semibold tabular-nums">{r.after}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p>
          The site is too new to have a year-earlier comparison, and searches about forming an LLC tend to rise toward the new year, so
          some of the gain may be seasonal. Even so, clicks stayed flat through September and October and rose within two weeks of
          the cleanup. Fewer pages got more clicks each: the remaining pages were shown twice as often as before.
        </p>

        <h2>What we learned</h2>
        <ul>
          <li>More pages is not more traffic. Pages that never earned a click were holding the rest of the site back.</li>
          <li>
            Most clicks come from searches too rare for Search Console to list one by one. A site this wide wins on the long tail, not
            on a few big keywords.
          </li>
          <li>Tools and lookups (a business name check, state business search guides) earn clicks that articles alone did not.</li>
        </ul>
      </div>

      <div className="mt-14 flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:gap-6">
        <AuditCta href="/#audit" />
        <p className="text-sm text-muted-foreground">See what HUI finds on your site. The audit is free.</p>
      </div>
    </main>
  );
}
