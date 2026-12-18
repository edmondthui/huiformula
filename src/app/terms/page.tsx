import type { Metadata } from "next";
import Link from "next/link";
import { LegalPage } from "@/components/legal-page";

export const metadata: Metadata = { title: "Terms of Service | HUI" };

export default function TermsPage() {
  return (
    <LegalPage title="Terms of Service" updated="December 18, 2026">
      <p>
        These terms govern your use of HUI, a service operated by Post-Earth Holdings LLC, a New Jersey limited liability company (&quot;we&quot;, &quot;us&quot;), at huiformula.com. By creating an account or using HUI you
        agree to them and to our <Link href="/privacy">Privacy Policy</Link>.
      </p>

      <h2>The service</h2>
      <p>
        HUI runs automated SEO audits of websites. The free audit is limited to one per website and one per account, and daily
        capacity is limited, so a request may be queued. Results are produced automatically, may be incomplete or wrong, and are not a
        guarantee of search rankings or traffic. Parts of a report are AI-generated and may contain errors, so check them before you act.
      </p>

      <h2>Authority over the sites you connect</h2>
      <p>
        You confirm that you own, or are authorized to manage, every website, WordPress site and Search Console property you connect to
        HUI. If you are an agency, you confirm that each client has authorized you to connect their site and let HUI change it. The free
        audit may be run on the public pages of any website, for analysis only.
      </p>

      <h2>Changes to your site</h2>
      <p>
        HUI proposes changes to your site, such as titles, meta descriptions, structured data and articles. You choose which types of
        change HUI may apply automatically; every other change waits for your approval. You are responsible for reviewing changes,
        keeping your own backups of your site, and for the content published on it. We are not responsible for changes in rankings,
        traffic or revenue, or for any change you approved or enabled for automatic application.
      </p>

      <h2>AI-generated content</h2>
      <p>
        Articles, fixes and reports written by AI may be inaccurate, out of date or resemble existing material. Review them before you
        publish. You are the publisher of everything that appears on your site.
      </p>

      <h2>Your AI key</h2>
      <p>
        When you connect your own AI key, HUI calls your AI provider on your behalf. You are responsible for all charges on your
        provider account and for following that provider&apos;s terms and usage policies.
      </p>
      <p>
        On a paid plan without your own key, HUI runs your AI work on its own free AI model at no extra charge. It is provided as is,
        with a monthly usage limit per account, and HUI may change the model or the limit. Connect your own key for the best results.
      </p>

      <h2>Acceptable use</h2>
      <ul>
        <li>Use the free audit for analysis only, and connect only sites you own or are authorized to manage.</li>
        <li>Do not use HUI to attack, overload or scrape websites.</li>
        <li>Do not try to bypass limits, for example by creating multiple accounts.</li>
        <li>We may suspend or close accounts for abuse.</li>
      </ul>

      <h2>Subscriptions and renewal</h2>
      <p>
        Paid plans are billed monthly or annually in advance, by card through Stripe or, for a Shopify store, through Shopify. Your plan renews automatically every month or year, at the
        then-current price, until you cancel. You can cancel anytime in Billing; cancelling takes effect at the end of the period you
        paid for, and you keep access until then. If you pay by card, we will email you before an annual plan renews. Prices may
        change with 30 days&rsquo; notice. You pay your own AI provider for the usage on your AI key.
      </p>
      <p>
        A plan you choose for a Shopify store is billed by Shopify, on your Shopify invoice. You can cancel it on HUI&rsquo;s Billing
        page or by removing the HUI app from your store. Either way, the plan runs to the end of the cycle you paid for.
      </p>

      <h2>Refunds</h2>
      <p>
        Full refund of your first payment if you ask within 14 days: email{" "}
        <a href="mailto:hello@huiformula.com">hello@huiformula.com</a>. After that, payments are non-refundable except where law
        requires; cancelling stops future renewals.
      </p>

      <h2>Founding discounts</h2>
      <p>
        A founding discount lasts as long as the subscription it was applied to stays active without cancellation or lapse. If you cancel,
        or a payment fails and the subscription ends, the discount ends with it.
      </p>

      <h2>Your content and ours</h2>
      <p>
        You keep all rights to your website. You give us permission to crawl and process it to provide the service. Reports are yours to
        use. The HUI software and brand remain ours.
      </p>

      <h2>Third-party services</h2>
      <p>
        HUI relies on third-party services to run, listed in the <Link href="/privacy">Privacy Policy</Link>. Their availability and
        terms are outside our control.
      </p>

      <h2>Disclaimers</h2>
      <p>
        HUI is provided &quot;as is&quot; and &quot;as available&quot;, without warranties of any kind, express or implied, including
        warranties of merchantability, fitness for a particular purpose and non-infringement, to the extent the law allows. We do not
        guarantee any search ranking, traffic or revenue result.
      </p>

      <h2>Indemnity</h2>
      <p>
        You will defend and indemnify us against third-party claims, and the resulting losses and reasonable costs, arising from a site
        or Search Console property you connected without authority, content published on your site, or your breach of your AI
        provider&apos;s terms.
      </p>

      <h2>Limitation of liability</h2>
      <p>
        To the extent the law allows, our total liability to you for any claim related to HUI is limited to the greater of the amount
        you paid us in the 12 months before the claim or USD 50. We are not liable for indirect or consequential losses, such as lost
        revenue or traffic.
      </p>

      <h2>Termination</h2>
      <p>
        You can stop using HUI at any time, and delete your account in Account settings or by emailing{" "}
        <a href="mailto:hello@huiformula.com">hello@huiformula.com</a>. We may end the free service, or your access, at any time.
      </p>

      <h2>Governing law</h2>
      <p>These terms are governed by the laws of the State of New Jersey, without regard to its conflict-of-laws rules. Any dispute will be brought in the state or federal courts located in New Jersey.</p>

      <h2>Changes</h2>
      <p>
        We may update these terms. We will change the date above and email account holders about material changes. Continuing to use
        HUI after a change means you accept it.
      </p>

      <h2>General</h2>
      <ul>
        <li>
          <strong>Severability:</strong> if any part of these terms is found unenforceable, the rest stays in effect.
        </li>
        <li>
          <strong>Entire agreement:</strong> these terms and the Privacy Policy are the whole agreement between you and us about HUI.
        </li>
        <li>
          <strong>Assignment:</strong> you may not transfer these terms without our written consent. We may transfer them as part of a
          merger, acquisition or sale of the business.
        </li>
        <li>
          <strong>Notices:</strong> we send notices to your account email. Send yours to{" "}
          <a href="mailto:hello@huiformula.com">hello@huiformula.com</a>.
        </li>
      </ul>

      <h2>Contact</h2>
      <p>
        <a href="mailto:hello@huiformula.com">hello@huiformula.com</a>
      </p>
    </LegalPage>
  );
}
