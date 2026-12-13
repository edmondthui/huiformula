import Link from "next/link";
import type { AuditReportView } from "@/lib/report/view";
import { ActionPlan, QuickWins } from "./action-plan";
import { CategorySection } from "./category-section";
import { CATEGORY_ORDER } from "./labels";
import { ScoreCard } from "./score-card";

function BlockedNotice({ domain }: { domain: string }) {
  return (
    <section role="alert" className="rounded-2xl border border-amber-300 bg-amber-50 p-6 sm:p-8">
      <h2 className="font-heading text-xl font-semibold">{domain} blocked HUI&apos;s crawler</h2>
      <p className="mt-2 text-sm">
        The site refused our requests (bot protection or access denied), so HUI has nothing to score. We do not guess, so there
        is no score below.
      </p>
      <p className="mt-3 text-sm font-medium">To run this audit, allow HUIbot:</p>
      <ul className="mt-1 list-disc space-y-1 pl-5 text-sm">
        <li>
          In robots.txt, make sure there is no <code className="rounded bg-amber-100 px-1">Disallow: /</code> rule for{" "}
          <code className="rounded bg-amber-100 px-1">HUIbot</code> or for all user agents.
        </li>
        <li>In your firewall, CDN or bot-protection settings, allow the user agent HUIbot.</li>
        <li>Then start a new audit from your dashboard.</li>
      </ul>
    </section>
  );
}

export function ReportView({ report }: { report: AuditReportView }) {
  const entryFor = (category: (typeof CATEGORY_ORDER)[number]) => report.notMeasured.find((n) => n.category === category);
  return (
    <div className="space-y-8">
      <header>
        <p className="text-sm text-muted-foreground">Audit report</p>
        <h1 className="font-heading text-3xl font-semibold tracking-tight sm:text-4xl break-all">{report.domain}</h1>
        {report.businessType ? (
          <p className="mt-2 text-sm">
            <span className="text-muted-foreground">HUI read this as:</span>{" "}
            <span className="font-medium">{report.businessType}</span>
          </p>
        ) : null}
      </header>

      {report.blocked ? <BlockedNotice domain={report.domain} /> : null}

      <ScoreCard score={report.score} partial={report.partial} notMeasured={report.notMeasured} />

      {!report.blocked ? (
        <>
          <QuickWins items={report.actionPlan} />

          <div className="space-y-4">
            <h2 className="font-heading text-2xl font-semibold">Findings by category</h2>
            {CATEGORY_ORDER.map((category) => (
              <CategorySection
                key={category}
                category={category}
                score={report.categoryScores[category]}
                entry={entryFor(category)}
                groups={report.findingGroups.filter((g) => g.category === category)}
              />
            ))}
          </div>

          <ActionPlan items={report.actionPlan} />
        </>
      ) : null}

      <footer className="rounded-2xl bg-primary p-8 text-primary-foreground">
        <h2 className="font-heading text-2xl font-semibold">Fix these automatically with HUI</h2>
        <p className="mt-2 max-w-prose text-sm text-primary-foreground/80">
          HUI can apply the safe fixes to your site, with your approval, and keep checking it every day.
        </p>
        <Link
          href="/pricing"
          className="mt-5 inline-flex h-10 items-center rounded-lg bg-background px-5 text-sm font-medium text-foreground outline-none transition-colors hover:bg-background/90 focus-visible:ring-3 focus-visible:ring-ring/60"
        >
          See what is coming
        </Link>
      </footer>
    </div>
  );
}
