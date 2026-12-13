import { UrlForm } from "@/components/url-form";

/** Closing call to action: the same form and button as the hero. */
export function FinalCta() {
  return (
    <section aria-labelledby="final-heading" className="border-t bg-card">
      <div className="mx-auto w-full max-w-5xl px-5 py-20 sm:py-24">
        <h2 id="final-heading" className="max-w-2xl text-balance font-heading text-3xl font-semibold leading-[1.1] tracking-tight sm:text-5xl">
          Find out what&apos;s stopping Google from showing your site.
        </h2>
        <p className="mt-4 max-w-lg text-muted-foreground">Your free report takes a few minutes. No card, no AI key.</p>
        <div className="mt-8">
          <UrlForm inputId="url-final" />
        </div>
      </div>
    </section>
  );
}
