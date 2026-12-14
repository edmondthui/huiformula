import type { Metadata } from "next";
import Image from "next/image";
import { AuditCta } from "@/components/home/audit-cta";
import { Eyebrow } from "@/components/ui/eyebrow";
import { PAGE_PAD } from "@/components/ui/page-spacing";

export const metadata: Metadata = {
  title: "Case study: Snack Plushies | HUI",
  description: "How a small Shopify store went from 59 to 668 clicks from Google in eight weeks. Numbers from Search Console and Shopify.",
};

/**
 * Figures: Google Search Console (sc-domain:snackplushies.com) and Shopify reports, pulled 2026-12-12.
 * The work started 2026-10-16. Keep every number here traceable to those two sources.
 */
const monthlyClicks: { month: string; clicks: number; after?: boolean; partial?: boolean }[] = [
  { month: "Jan", clicks: 37 },
  { month: "Feb", clicks: 20 },
  { month: "Mar", clicks: 46 },
  { month: "Apr", clicks: 77 },
  { month: "May", clicks: 60 },
  { month: "Jun", clicks: 51 },
  { month: "Jul", clicks: 149 },
  { month: "Aug", clicks: 55 },
  { month: "Sep", clicks: 59 },
  { month: "Oct", clicks: 93 },
  { month: "Nov", clicks: 429, after: true },
  { month: "Dec 1–11", clicks: 405, after: true, partial: true },
];

const rows: { label: string; before: string; after: string; lastYear: string }[] = [
  { label: "Clicks from Google", before: "59", after: "668", lastYear: "65" },
  { label: "Times shown in Google", before: "3,761", after: "60,597", lastYear: "1,372" },
  { label: "Searches with a first-page average position", before: "40", after: "218", lastYear: "n/a" },
];

const salesRows: { label: string; before: string; after: string; lastYear: string }[] = [
  { label: "Store visits from search engines", before: "160", after: "1,114", lastYear: "113" },
  { label: "Orders from search engines", before: "1", after: "11", lastYear: "1" },
  { label: "Sales from those orders", before: "$38", after: "$259", lastYear: "$18" },
];

function CompareTable({ caption, head, data }: { caption: string; head: [string, string, string]; data: typeof rows }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <caption className="mb-3 text-left text-sm text-muted-foreground">{caption}</caption>
        <thead>
          <tr className="border-b">
            <th scope="col" className="py-2 pr-4 font-medium">Metric</th>
            {head.map((h) => (
              <th key={h} scope="col" className="py-2 pr-4 text-right font-medium">{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.map((r) => (
            <tr key={r.label} className="border-b last:border-0">
              <th scope="row" className="py-2 pr-4 font-normal">{r.label}</th>
              <td className="py-2 pr-4 text-right tabular-nums text-muted-foreground">{r.before}</td>
              <td className="py-2 pr-4 text-right font-semibold tabular-nums">{r.after}</td>
              <td className="py-2 text-right tabular-nums text-muted-foreground">{r.lastYear}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function SnackPlushiesCaseStudy() {
  const max = Math.max(...monthlyClicks.map((m) => m.clicks));
  return (
    <main className={`mx-auto w-full max-w-3xl flex-1 ${PAGE_PAD}`}>
      <div className="flex flex-wrap items-center gap-3">
        <Eyebrow>Case study</Eyebrow>
        <span className="rounded-full bg-fog-100 px-3 py-1.5">
          <Image src="/proof/snack-plushies-logo.png" alt="Snack Plushies logo" width={435} height={190} className="h-6 w-auto" />
        </span>
      </div>
      <h1 className="mt-6 text-4xl font-semibold leading-[1.08] tracking-[-0.035em] sm:text-5xl">
        Snack Plushies: from 59 to 668 clicks from Google in eight weeks
      </h1>
      <p className="mt-6 rounded-2xl border border-accent-500/20 bg-accent-500/[0.06] p-4 text-sm leading-relaxed text-fog-300">
        Disclosure: Snack Plushies is owned by HUI&apos;s founder. It is the store where the workflow HUI runs was built and tested.
        Every number below comes from the store&apos;s own Google Search Console and Shopify reports.
      </p>

      <div className="mt-10 space-y-4 leading-relaxed [&_h2]:mt-12 [&_h2]:font-heading [&_h2]:text-2xl [&_h2]:font-semibold [&_ul]:list-disc [&_ul]:space-y-2 [&_ul]:pl-6">
        <h2>The store</h2>
        <p>
          Snack Plushies sells four plushies shaped like snacks, such as a cheddar fish cracker and a martini olive, on Shopify and
          Amazon. Before October 16, 2026, the site had seven blog posts. Google showed it about 3,800 times a month, and almost every
          click Google could tie to a search came from someone typing the brand name.
        </p>

        <h2>What was done</h2>
        <p>Starting October 16, the site ran the same daily loop HUI runs for customers:</p>
        <ul>
          <li>
            <strong>Fixed what the audit found.</strong> Product and organization structured data, honest review ratings, meta
            descriptions that were escaped twice, a logo wrapped in a heading tag, a share image, and an llms.txt file for AI search tools.
          </li>
          <li>
            <strong>Wrote articles people search for.</strong> 51 articles in eight weeks, chosen from keyword research: gift guides, a
            stuffed animal size guide, Jellycat alternatives.
          </li>
          <li>
            <strong>Pointed internal links at the right pages.</strong> Each search phrase got one page that should rank for it, and links
            across all articles were rewritten to use those phrases.
          </li>
          <li>
            <strong>Measured every day.</strong> Rankings and Search Console were checked daily, and any drop was looked at before new work.
          </li>
        </ul>

        <h2>Clicks from Google, by month</h2>
        <figure>
          <div className="flex h-56 items-end gap-1.5 border-b sm:gap-2" role="img" aria-label="Monthly clicks from Google in 2026. Between 20 and 149 a month from January to October, then 429 in November and 405 in December 1 to 11.">
            {monthlyClicks.map((m) => (
              <div key={m.month} className="flex h-full flex-1 flex-col items-center justify-end gap-1">
                <span className="text-xs tabular-nums text-muted-foreground">{m.clicks}</span>
                <div
                  className={`w-full rounded-t ${m.after ? "bg-gradient-to-t from-accent-600 to-accent-400" : "bg-ink-500"} ${m.partial ? "opacity-80" : ""}`}
                  style={{ height: `${(m.clicks / max) * 85}%` }}
                />
              </div>
            ))}
          </div>
          <div className="mt-2 flex gap-1.5 sm:gap-2">
            {monthlyClicks.map((m) => (
              <span key={m.month} className="flex-1 text-center text-[11px] text-muted-foreground">{m.month}</span>
            ))}
          </div>
          <figcaption className="mt-3 text-sm text-muted-foreground">
            Google Search Console, 2026. The work began October 16. December covers only the 1st to the 11th.
          </figcaption>
        </figure>

        <h2>Search results</h2>
        <CompareTable
          caption="Google Search Console. Before: Sep 17 – Oct 14, 2026. After: Nov 12 – Dec 9, 2026. Last year: Nov 12 – Dec 9, 2025."
          head={["Before", "After", "Same weeks, 2025"]}
          data={rows}
        />
        <p>
          The 2025 column is there because these are gifts, and December is busy. The same four weeks last year brought 65 clicks, so the
          season alone does not explain 668.
        </p>

        <h2>Visits and sales</h2>
        <CompareTable
          caption="Shopify reports, visits and orders whose source was a search engine. Before: Aug 20 – Oct 15, 2026. After: Oct 16 – Dec 11, 2026. Last year: Oct 16 – Dec 11, 2025."
          head={["Before", "After", "Same weeks, 2025"]}
          data={salesRows}
        />
        <p>
          The sales are small, and we&apos;d rather show them as they are. Most of the new visitors land on gift guides and read before
          they buy, and Shopify credits an order to search only when the buyer&apos;s last visit came from a search engine. All 11
          search orders started on a product page or the homepage.
        </p>

        <h2>What we learned</h2>
        <ul>
          <li>Articles that answer a gift question (&ldquo;gifts for your boyfriend&apos;s mom&rdquo;) brought the most new clicks.</li>
          <li>The size guide, an evergreen article, grew from 11 to 90 clicks per 28 days once other pages linked to it with clear words.</li>
          <li>Links matter as much as articles: the homepage was outranking the product page for its own product until links were fixed.</li>
        </ul>
      </div>

      <div className="mt-14 flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:gap-6">
        <AuditCta href="/#audit" />
        <p className="text-sm text-muted-foreground">See what HUI finds on your site. The audit is free.</p>
      </div>
    </main>
  );
}
