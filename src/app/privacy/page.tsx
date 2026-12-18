import type { Metadata } from "next";
import Link from "next/link";
import { LegalPage } from "@/components/legal-page";

export const metadata: Metadata = { title: "Privacy Policy | HUI" };

export default function PrivacyPage() {
  return (
    <LegalPage title="Privacy Policy" updated="December 18, 2026">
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
          <strong>Your AI key:</strong> if you connect one, the provider, model, an optional custom address, the key encrypted at rest
          and its last four characters, and any monthly usage cap you set. We use the key only to call the AI provider you chose on
          your behalf.
        </li>
        <li>
          <strong>WordPress connection:</strong> if you connect a WordPress site, its address, the username and an Application Password
          encrypted at rest, plus the plugin version and which SEO plugin it runs.
        </li>
        <li>
          <strong>Shopify connection:</strong> if you install HUI in your Shopify store, the store&apos;s address (its myshopify.com
          address and main domain) and name, and HUI&apos;s access to the store, encrypted at rest. HUI reads and changes your products,
          collections, pages, blog posts and their images only. It never reads customer or order data from Shopify.
        </li>
        <li>
          <strong>Site monitoring and changes:</strong> snapshots of your site&apos;s public pages from each daily check, a history of what
          changed between checks, and every change HUI proposes or makes, with the value before and after so it can be undone, who
          approved it and when, and which change types you let HUI apply automatically.
        </li>
        <li>
          <strong>Articles:</strong> the article topics HUI suggests or you add, and, when you use the article writer, your interview
          answers and the drafts it writes. Per site we also keep a voice file (how your writing sounds) and a story file (facts and
          experiences from your interviews). You can read and edit both in the site&apos;s settings.
        </li>
        <li>
          <strong>Google Search Console:</strong> only if you connect it. See the next section.
        </li>
        <li>
          <strong>Waitlist:</strong> your email address, if you join the pricing waitlist.
        </li>
        <li>
          <strong>Billing:</strong> Payments by card are processed by Stripe. We store your Stripe customer and subscription IDs, your plan and
          its status, never card numbers. A plan chosen for a Shopify store is billed by Shopify. For that billing, HUI receives from
          Shopify and stores the store&apos;s domain and name, your plan, its status and when the current cycle ends, with Shopify&apos;s ID
          for the charge.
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
          <strong>AI topic suggestions:</strong> we send the Search Console queries your site appears for (with impressions and
          position) to the AI model that runs your account, only to suggest article topics and draft fixes, such as FAQ sections, for
          that site. With your own AI key, that is the provider you chose, which handles it under its terms with you. On a paid plan
          without your own key, it is HUI&apos;s AI model (see the Google Gemini API below). Free audits never send Search Console data.
        </li>
        <li>
          <strong>What we never do:</strong> change anything in your Search Console account, sell this data, use it for advertising,
          use it to train AI models, share it with anyone except as needed to run HUI for you (including your AI provider, as above),
          or let people read it except where you ask us to, for security, or as the law requires.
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
          Google&apos;s Gemini API, through HUI&apos;s own Google account: AI analysis of samples of the audited site&apos;s public pages
          for free audits, and, for paid accounts that haven&apos;t connected their own AI key, the page content, interview answers and
          Search Console queries their audits, fixes, topic suggestions and articles need. This runs on Google&apos;s free tier, under
          which Google may use what it receives to improve its products. Connect your own AI key to keep your data off it. We never send
          your password. Your account email is not sent.
        </li>
        <li>
          The AI provider you choose with your own key (Anthropic, OpenAI, Google, or another OpenAI-compatible service) receives page
          content, your interview answers and Search Console queries, to run your audits, fixes, topic suggestions and articles. Its
          terms and retention apply.
        </li>
        <li>Google PageSpeed Insights API: we send it public page URLs only.</li>
        <li>Google: only if you choose Google sign-in or connect Search Console.</li>
        <li>Your WordPress site: if you connect it, we send it the changes and articles you approve or set to apply automatically.</li>
        <li>Your Shopify store: if you connect it, we send it the changes and articles you approve or set to apply automatically.</li>
      </ul>
      <p>
        Our data is stored and processed in the United States. If you use HUI from outside the United States, your data is transferred
        to and processed in the United States, and to wherever the AI provider you choose processes it.
      </p>

      <h2>Our crawler</h2>
      <p>
        HUI&apos;s crawler identifies itself as HUIbot, respects robots.txt and only fetches public pages.{" "}
        <Link href="/bot">Learn more about HUIbot</Link>.
      </p>

      <h2>How long we keep data</h2>
      <ul>
        <li>
          Account data is kept until you delete your account. You can delete it yourself in Account settings, or email{" "}
          <a href="mailto:hello@huiformula.com">hello@huiformula.com</a>. We then delete your account, sites, audits, connections, keys
          and articles within 30 days, except billing records, which we keep as long as tax law requires.
        </li>
        <li>Audit data, page snapshots and change history are kept with your account.</li>
        <li>
          Interview transcripts are deleted 90 days after the article is published or rejected, and unfinished interviews you leave
          untouched for 90 days are deleted. The article itself is kept while the site exists. Your voice file and story file are kept
          until you delete your account.
        </li>
        <li>
          When you remove HUI from your Shopify store, we delete HUI&apos;s access to it at once and disconnect your site. 48 hours later,
          when Shopify asks us to, we delete the store&apos;s record and its connection. Your site and HUI&apos;s articles stay with your
          account.
        </li>
        <li>Free-audit limit records (domain and IP address) are kept for up to 12 months to enforce the limits.</li>
        <li>Session records, with their IP address and user agent, are kept for up to 12 months.</li>
        <li>Server logs are kept according to our hosting provider&apos;s retention.</li>
      </ul>

      <h2>Your rights</h2>
      <p>
        You can ask us for access to your data, correction, deletion or an export. Depending on where you live, laws such as the GDPR
        or the CCPA may give you these and other rights. Email <a href="mailto:hello@huiformula.com">hello@huiformula.com</a> and we
        will respond. California residents: we do not sell or share your personal information.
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
