import Link from "next/link";
import { STOREFRONT_LOCKED_MESSAGE } from "@/lib/crawl/storefront-password";
import { FREE_AUDIT_AGAIN_TEXT, freeAuditAgainHref } from "@/lib/free-audit/messages";
import { PLAN_LINK_LABEL, type PlanDestination } from "@/lib/billing/plan-links";
import type { AuditReportView, NoEvidenceKind } from "@/lib/report/view";
import { ActionPlan, QuickWins } from "./action-plan";
import { CategorySection } from "./category-section";
import { CATEGORY_ORDER } from "./labels";
import { ScoreCard } from "./score-card";

function AgainLink({ report }: { report: AuditReportView }) {
  if (report.mode !== "free") return null;
  return (
    <p className="mt-4 text-sm">
      This did not use up your free audit.{" "}
      <Link href={freeAuditAgainHref(report.siteUrl)} className="font-medium underline underline-offset-4">
        {FREE_AUDIT_AGAIN_TEXT}
      </Link>
      .
    </p>
  );
}

const code = (text: string) => <code className="rounded bg-amber-400/15 px-1 text-amber-200">{text}</code>;

/**
 * Shown instead of findings when nothing could be measured (blocked, robots.txt, no page loaded, or
 * a storefront behind a password). `settingsHref`: the site's Settings, only for a viewer who can use it.
 */
function NoEvidenceNotice({ report, kind, settingsHref }: { report: AuditReportView; kind: NoEvidenceKind; settingsHref: string | null }) {
  const { domain } = report;
  if (kind === "locked") {
    return (
      <section role="alert" className="rounded-3xl border border-amber-400/25 bg-amber-400/[0.06] p-6 sm:p-8">
        <h2 className="font-heading text-xl font-semibold">{domain}&apos;s storefront is behind a password</h2>
        <p className="mt-2 text-sm">{STOREFRONT_LOCKED_MESSAGE}</p>
        {settingsHref ? (
          <p className="mt-3 text-sm">
            <Link href={settingsHref} className="font-medium underline underline-offset-4">Enter the storefront password</Link>
          </p>
        ) : null}
        <AgainLink report={report} />
      </section>
    );
  }
  return (
    <section role="alert" className="rounded-3xl border border-amber-400/25 bg-amber-400/[0.06] p-6 sm:p-8">
      {kind === "blocked" ? (
        <>
          <h2 className="font-heading text-xl font-semibold">{domain} blocked HUI&apos;s crawler</h2>
          <p className="mt-2 text-sm">
            The site refused our requests (bot protection or access denied), so HUI has nothing to score. We do not guess, so
            there is no score below.
          </p>
        </>
      ) : kind === "robots" ? (
        <>
          <h2 className="font-heading text-xl font-semibold">{domain}&apos;s robots.txt blocks HUI&apos;s crawler</h2>
          <p className="mt-2 text-sm">
            Your robots.txt does not allow HUIbot to read your pages, so HUI has nothing to score. We do not guess, so there is
            no score below.
          </p>
        </>
      ) : (
        <>
          <h2 className="font-heading text-xl font-semibold">HUI could not load any page of {domain}</h2>
          <p className="mt-2 text-sm">
            Every page we tried returned an error or was not a web page, so HUI has nothing to score. Check that the site loads
            in a browser.
          </p>
        </>
      )}
      {kind !== "no_pages" ? (
        <>
          <p className="mt-3 text-sm font-medium">To run this audit, allow HUIbot:</p>
          <ul className="mt-1 list-disc space-y-1 pl-5 text-sm">
            <li>
              In robots.txt, make sure there is no {code("Disallow: /")} rule for {code("HUIbot")} or for all user agents.
            </li>
            {kind === "blocked" ? <li>In your firewall, CDN or bot-protection settings, allow the user agent HUIbot.</li> : null}
          </ul>
        </>
      ) : null}
      <AgainLink report={report} />
    </section>
  );
}

/**
 * `fixesHref`: the owner's fixes page when the account has paid access. The closing box then
 * sends them to apply the action plan instead of pitching the plans. `settingsHref`: the site's
 * Settings, given only where the viewer owns the site (the locked-storefront notice links there).
 * `destination`: where a viewer without paid access chooses a plan; without one (a signed-out
 * viewer) the public pricing page. A locked storefront's report has no closing box: there is nothing to apply.
 */
export function ReportView({
  report,
  fixesHref = null,
  settingsHref = null,
  destination = { route: "stripe", href: "/pricing" },
}: {
  report: AuditReportView;
  fixesHref?: string | null;
  settingsHref?: string | null;
  destination?: PlanDestination;
}) {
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

      {report.noEvidence ? <NoEvidenceNotice report={report} kind={report.noEvidence} settingsHref={settingsHref} /> : null}

      <ScoreCard score={report.score} partial={report.partial} notMeasured={report.notMeasured} />

      {!report.noEvidence ? (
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

      {report.noEvidence === "locked" ? null : (
      <footer className="card-hairline glass relative overflow-hidden rounded-[2rem] p-8 sm:p-10">
        <div aria-hidden className="pointer-events-none absolute inset-0 opacity-90" style={{ background: "radial-gradient(70% 100% at 50% 0%, rgba(155,253,92,0.14) 0%, transparent 65%)" }} />
        <div aria-hidden className="grid-lines absolute inset-0 opacity-40" />
        <div className="relative">
        {fixesHref ? (
          <>
            <h2 className="text-2xl font-semibold sm:text-3xl">Apply your action plan</h2>
            <p className="mt-2 max-w-prose text-sm leading-relaxed text-fog-400">
              HUI turns this plan into fixes for your site. Review them and approve the ones you want applied.
            </p>
          </>
        ) : (
          <>
            <h2 className="text-2xl font-semibold sm:text-3xl">Fix these automatically with HUI</h2>
            <p className="mt-2 max-w-prose text-sm leading-relaxed text-fog-400">
              HUI can apply the safe fixes to your site, with your approval, and keep checking it every day.
            </p>
          </>
        )}
        <Link
          href={fixesHref ?? destination.href}
          className="mt-6 inline-flex h-11 items-center rounded-full bg-accent-500 px-6 text-sm font-medium text-ink-950 transition-colors hover:bg-accent-400"
        >
          {fixesHref ? "Review fixes" : destination.route === "shopify" ? PLAN_LINK_LABEL.see : "See what is coming"}
        </Link>
        </div>
      </footer>
      )}
    </div>
  );
}
