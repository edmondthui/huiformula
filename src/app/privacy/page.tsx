import type { Metadata } from "next";
import Link from "next/link";
import { LegalPage } from "@/components/legal-page";

export const metadata: Metadata = { title: "Privacy Policy | HUI" };

export default function PrivacyPage() {
  return (
    <LegalPage title="Privacy Policy">
      {/* OWNER TODO: add the legal entity name that operates HUI (the text below uses "HUI" until you do). */}
      <p>
        This policy explains what personal data HUI (&quot;we&quot;, &quot;us&quot;) collects at huiformula.com, why, and what you can do about it.
        Questions: <a href="mailto:hello@huiformula.com">hello@huiformula.com</a>.
      </p>

      <h2>What we collect</h2>
      <ul>
        <li>
          <strong>Account:</strong> your name, email address, a password (stored only as a hash by our authentication system) and
          whether your email is verified. If you sign in with Google, we receive your name, email and profile image from Google.
        </li>
        <li>
          <strong>Sessions:</strong> a session cookie, plus the IP address and user agent recorded with each session.
        </li>
        <li>
          <strong>Free-audit limits:</strong> the IP address of the request, the audited domain and your account. We keep these to
          enforce one free audit per website and per account, and three per network per day.
        </li>
        <li>
          <strong>Audit data:</strong> the URL you submit and the publicly available pages of that site that we crawl (up to 25 pages
          for a free audit): page text samples, titles, meta tags, headings, links, structured data, robots.txt and sitemaps. For some
          pages we also get Google PageSpeed Insights results. We store the resulting findings, scores and action plan.
        </li>
        <li>
          <strong>Waitlist:</strong> your email address, if you join the pricing waitlist.
        </li>
      </ul>
      <p>
        We do not sell personal data. We do not run advertising trackers, and we do not use analytics cookies. The only cookie we set is
        the session cookie that keeps you signed in.
      </p>

      <h2>Who processes your data</h2>
      <ul>
        <li>Vercel: hosting.</li>
        <li>Neon: our database (US East).</li>
        <li>Trigger.dev: background jobs that run audits.</li>
        <li>Resend: transactional email, such as verification emails.</li>
        <li>
          OpenRouter, which routes requests to Google&apos;s Gemini model: AI analysis of samples of the audited site&apos;s public pages.
          We never send your password. Your account email is not sent.
        </li>
        <li>Google PageSpeed Insights API: we send it public page URLs only.</li>
        <li>Google: only if you choose Google sign-in.</li>
      </ul>
      <p>Our data is stored and processed in the United States.</p>

      <h2>Our crawler</h2>
      <p>
        HUI&apos;s crawler identifies itself as HUIbot, respects robots.txt and only fetches public pages.{" "}
        <Link href="/bot">Learn more about HUIbot</Link>.
      </p>

      <h2>How long we keep data</h2>
      <ul>
        <li>
          Account data is kept until you delete your account. To request deletion, email{" "}
          <a href="mailto:hello@huiformula.com">hello@huiformula.com</a>. We will delete your account, sites and audits within 30 days.
        </li>
        <li>Audit data is kept with your account.</li>
        <li>Free-audit limit records (domain and IP address) may be kept for up to 12 months to enforce the limits.</li>
        <li>Server logs are kept according to our hosting provider&apos;s retention.</li>
      </ul>

      <h2>Your rights</h2>
      <p>
        You can ask us for access to your data, correction, deletion or an export. Depending on where you live, laws such as the GDPR
        or the CCPA may give you these and other rights. Email <a href="mailto:hello@huiformula.com">hello@huiformula.com</a> and we
        will respond.
      </p>

      <h2>Security</h2>
      <p>
        Passwords are hashed, connections are encrypted, and secrets are encrypted at rest. No system is perfectly secure, so we cannot
        guarantee absolute security.
      </p>

      <h2>Children</h2>
      <p>HUI is not for people under 16, and we do not knowingly collect their data.</p>

      <h2>Changes</h2>
      <p>
        When we change this policy we will update the date above and email account holders about material changes.
      </p>

      <h2>Contact</h2>
      <p>
        <a href="mailto:hello@huiformula.com">hello@huiformula.com</a>
      </p>
    </LegalPage>
  );
}
