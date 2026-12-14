import type { Metadata } from "next";
import Link from "next/link";
import { LegalPage } from "@/components/legal-page";

export const metadata: Metadata = { title: "Privacy Policy | HUI" };

export default function PrivacyPage() {
  return (
    <LegalPage title="Privacy Policy">
      <p>
        This policy explains what personal data HUI, operated by Post-Earth Holdings LLC (&quot;we&quot;, &quot;us&quot;), collects at huiformula.com, why, and what you can do about it.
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
          <strong>Google Search Console:</strong> only if you connect it. See the next section.
        </li>
        <li>
          <strong>Waitlist:</strong> your email address, if you join the pricing waitlist.
        </li>
        <li>
          <strong>Billing:</strong> Payments are processed by Stripe. We store your Stripe customer and subscription IDs, your plan and
          its status, never card numbers.
        </li>
      </ul>
      <p>
        We do not sell personal data. We do not run advertising trackers, and we do not use analytics cookies. The only cookie we set is
        the session cookie that keeps you signed in.
      </p>

      <h2>Google Search Console data</h2>
      <p>
        If you connect Google Search Console to a site in HUI, we ask Google for read-only access (the{" "}
        <code>webmasters.readonly</code> scope) plus your Google account&apos;s email address. We use it only to show you how that site
        performs in Google Search and to decide which fixes and articles to prioritize for it.
      </p>
      <ul>
        <li>
          <strong>What we read:</strong> the Search Console properties you can access, so you can pick the one that matches your site, and
          that property&apos;s search performance: the queries and pages people found it through, with clicks, impressions, click-through
          rate and average position.
        </li>
        <li>
          <strong>What we store:</strong> the Google email you connected, the property you chose, a refresh token encrypted at rest,
          daily click and impression totals (kept for up to 480 days), the most recent query and page reports for your site, and daily
          reports for you that summarize them (kept for up to 90 days).
        </li>
        <li>
          <strong>What we never do:</strong> change anything in your Search Console account, sell this data, use it for advertising,
          share it with anyone except as needed to run HUI for you, let people read it except where you ask us to, for security, or as
          the law requires, or send it to AI model providers or use it to train AI models.
        </li>
        <li>
          <strong>Disconnecting:</strong> you can disconnect Search Console in your site&apos;s settings at any time. We then delete the
          stored token, daily totals and query and page reports for that site (daily summaries expire within 90 days), and revoke our access with Google unless another of your sites still uses the
          same Google account. You can also remove HUI&apos;s access yourself from your{" "}
          <a href="https://myaccount.google.com/permissions">Google account permissions</a>.
        </li>
      </ul>
      <p>
        HUI&apos;s use and transfer to any other app of information received from Google APIs will adhere to the{" "}
        <a href="https://developers.google.com/terms/api-services-user-data-policy">Google API Services User Data Policy</a>, including
        the Limited Use requirements.
      </p>

      <h2>Who processes your data</h2>
      <ul>
        <li>Vercel: hosting.</li>
        <li>Neon: our database (US East).</li>
        <li>Trigger.dev: background jobs that run audits.</li>
        <li>Resend: transactional email, such as verification emails.</li>
        <li>Stripe: payments. You enter your card details on Stripe&apos;s page, not ours.</li>
        <li>
          OpenRouter, which routes requests to Google&apos;s Gemini model: AI analysis of samples of the audited site&apos;s public pages.
          We never send your password. Your account email is not sent.
        </li>
        <li>Google PageSpeed Insights API: we send it public page URLs only.</li>
        <li>Google: only if you choose Google sign-in or connect Search Console.</li>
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
