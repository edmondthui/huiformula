import type { Metadata } from "next";
import Link from "next/link";
import { LegalPage } from "@/components/legal-page";

export const metadata: Metadata = { title: "HUIbot | HUI" };

export default function BotPage() {
  return (
    <LegalPage title="HUIbot" updated="December 14, 2026">
      <p>
        HUIbot is the crawler behind HUI&apos;s automated SEO audits. It only fetches public pages, and only when someone asks HUI to
        audit that site. It does not crawl the web at large.
      </p>

      <h2>How it behaves</h2>
      <ul>
        <li>It identifies itself as <code>HUIbot/1.0 (+https://huiformula.com/bot)</code>.</li>
        <li>It respects robots.txt.</li>
        <li>It waits at least 1 second between requests to the same host.</li>
        <li>It fetches up to 25 pages for a free audit and up to 100 for a paid audit.</li>
      </ul>

      <h2>How to block it</h2>
      <p>Add this to your robots.txt:</p>
      <pre className="overflow-x-auto rounded-2xl border border-ink-700/60 bg-ink-900/70 p-4 font-mono text-sm text-accent-300">{`User-agent: HUIbot\nDisallow: /`}</pre>
      <p>
        If your firewall or bot protection blocks HUIbot, audits of your site will report that they could not read your pages.
      </p>

      <h2>Contact</h2>
      <p>
        Questions or problems with HUIbot: <a href="mailto:hello@huiformula.com">hello@huiformula.com</a>. See also our{" "}
        <Link href="/privacy">Privacy Policy</Link>.
      </p>
    </LegalPage>
  );
}
