import { Mail, MapPin, Timer } from "lucide-react";
import Link from "next/link";
import { Brand } from "@/components/brand";
import { PingDot } from "@/components/ui/eyebrow";

const COLUMN = "text-xs font-semibold uppercase tracking-[0.14em] text-fog-500";
const LINK = "w-fit text-sm text-fog-300 transition-colors hover:text-accent-400";
const CONTACT = "hello@huiformula.com";

const PAGES = [
  { href: "/", label: "Home" },
  { href: "/pricing", label: "Pricing" },
  { href: "/case-studies/snack-plushies", label: "Case study: Snack Plushies" },
  { href: "/case-studies/mystatellc", label: "Case study: MyStateLLC" },
  { href: "/sign-in", label: "Sign in" },
];

const PRODUCT = [
  { href: "/#audit", label: "Free SEO audit" },
  { href: "/#how", label: "How it works" },
  { href: "/#benefits", label: "What you get" },
  { href: "/#faq", label: "FAQ" },
];

/** Footer (design.md §4.8): brand column, two link columns, contact, bottom bar. */
export function SiteFooter() {
  return (
    <footer className="relative mt-auto border-t border-ink-700/60">
      <div aria-hidden className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-accent-500/40 to-transparent" />
      <div className="mx-auto w-full max-w-7xl px-5 py-16 md:px-8">
        <div className="grid gap-12 lg:grid-cols-[1.4fr_1fr_1fr_1fr]">
          <div className="flex flex-col gap-5">
            <Brand />
            <p className="max-w-xs text-sm leading-relaxed text-fog-400">
              HUI audits your site, fixes what&apos;s broken with your approval, writes and publishes articles, and checks Google
              Search Console every day.
            </p>
            <div className="flex gap-2">
              <a
                href={`mailto:${CONTACT}`}
                aria-label="Email HUI"
                className="flex size-9 items-center justify-center rounded-full border border-ink-600 text-fog-400 transition-all duration-300 hover:-translate-y-0.5 hover:border-accent-500/40 hover:text-accent-400"
              >
                <Mail aria-hidden className="size-4" />
              </a>
            </div>
          </div>
          <nav aria-label="Pages" className="flex flex-col gap-3">
            <h3 className={COLUMN}>Pages</h3>
            {PAGES.map((l) => <Link key={l.href} href={l.href} className={LINK}>{l.label}</Link>)}
          </nav>
          <nav aria-label="Product" className="flex flex-col gap-3">
            <h3 className={COLUMN}>Product</h3>
            {PRODUCT.map((l) => <Link key={l.href} href={l.href} className={LINK}>{l.label}</Link>)}
          </nav>
          <div className="flex flex-col gap-3">
            <h3 className={COLUMN}>Contact</h3>
            <a href={`mailto:${CONTACT}`} className="inline-flex w-fit items-center gap-2 break-all text-sm text-fog-300 transition-colors hover:text-accent-400">
              <Mail aria-hidden className="size-4 shrink-0" />
              {CONTACT}
            </a>
            <p className="inline-flex items-start gap-2 text-sm text-fog-400"><MapPin aria-hidden className="mt-0.5 size-4 shrink-0" />Works on any public website</p>
            <p className="inline-flex items-center gap-2 text-sm text-fog-400"><Timer aria-hidden className="size-4 shrink-0" />Free audit in a few minutes</p>
          </div>
        </div>
        <div className="mt-14 flex flex-col gap-4 border-t border-ink-700/60 pt-6 sm:flex-row sm:items-center sm:justify-between">
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fog-500">
            <span>© 2026 HUI. All rights reserved.</span>
            <Link href="/privacy" className="transition-colors hover:text-fog-300">Privacy</Link>
            <Link href="/terms" className="transition-colors hover:text-fog-300">Terms</Link>
          </p>
          <p className="inline-flex items-center gap-2 text-xs text-fog-500">
            <PingDot />
            Free SEO audit, no card needed
          </p>
        </div>
      </div>
    </footer>
  );
}
