import type { Metadata } from "next";
import Link from "next/link";
import { LegalPage } from "@/components/legal-page";

export const metadata: Metadata = { title: "Terms of Service | HUI" };

export default function TermsPage() {
  return (
    <LegalPage title="Terms of Service">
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

      <h2>Acceptable use</h2>
      <ul>
        <li>Only request audits of websites you own or are authorized to analyze.</li>
        <li>Do not use HUI to attack, overload or scrape websites.</li>
        <li>Do not try to bypass limits, for example by creating multiple accounts.</li>
        <li>We may suspend or close accounts for abuse.</li>
      </ul>

      <h2>Paid plans</h2>
      <p>
        Paid plans are billed monthly or annually in advance through Stripe. You can cancel anytime in the billing portal and keep
        access to the end of the period you paid for. We offer a 14-day money-back guarantee on your first payment: email
        hello@huiformula.com. Prices may change with 30 days&rsquo; notice. You pay your own AI provider for the usage on your AI key.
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
        HUI is provided &quot;as is&quot; and &quot;as available&quot;, without warranties of any kind, to the extent the law allows.
      </p>

      <h2>Limitation of liability</h2>
      <p>
        To the extent the law allows, our total liability to you for any claim related to HUI is limited to the greater of the amount
        you paid us in the 12 months before the claim or USD 50. We are not liable for indirect or consequential losses, such as lost
        revenue or traffic.
      </p>

      <h2>Termination</h2>
      <p>
        You can stop using HUI at any time, and ask us to delete your account at{" "}
        <a href="mailto:hello@huiformula.com">hello@huiformula.com</a>. We may end the free service, or your access, at any time.
      </p>

      <h2>Governing law</h2>
      <p>These terms are governed by the laws of the State of New Jersey, without regard to its conflict-of-laws rules. Any dispute will be brought in the state or federal courts located in New Jersey.</p>

      <h2>Changes</h2>
      <p>
        We may update these terms. We will change the date above and email account holders about material changes. Continuing to use
        HUI after a change means you accept it.
      </p>

      <h2>Contact</h2>
      <p>
        <a href="mailto:hello@huiformula.com">hello@huiformula.com</a>
      </p>
    </LegalPage>
  );
}
