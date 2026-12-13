import Link from "next/link";

const link = "rounded underline-offset-4 outline-none hover:text-foreground hover:underline focus-visible:ring-3 focus-visible:ring-ring/50";

export function SiteFooter() {
  return (
    <footer className="border-t">
      <div className="mx-auto flex w-full max-w-5xl flex-wrap items-center justify-between gap-x-6 gap-y-2 px-5 py-6 text-sm text-muted-foreground">
        <nav aria-label="Footer" className="flex gap-5">
          <Link href="/privacy" className={link}>Privacy</Link>
          <Link href="/terms" className={link}>Terms</Link>
          <Link href="/pricing" className={link}>Pricing</Link>
          <Link href="/case-studies/snack-plushies" className={link}>Case study</Link>
        </nav>
        <p>
          Contact: <a href="mailto:hello@postearthholdings.com" className={link}>hello@postearthholdings.com</a>
        </p>
      </div>
    </footer>
  );
}
