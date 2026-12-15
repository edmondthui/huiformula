import { Timer } from "lucide-react";
import { Reveal } from "@/components/reveal";
import { AccentPill } from "@/components/ui/eyebrow";
import { SessionSwitch, DashboardCta } from "@/components/session-cta";
import { UrlForm } from "@/components/url-form";

/** Closing call to action (design.md §4.7): the same form and button as the hero, in a glass panel. */
export function FinalCta() {
  return (
    <section aria-labelledby="final-heading" className="relative py-24 sm:py-32">
      <div className="mx-auto w-full max-w-7xl px-5 md:px-8">
        <Reveal>
          <div className="card-hairline glass relative overflow-hidden rounded-[2rem] px-6 py-16 text-center sm:px-16 sm:py-20">
            <div
              aria-hidden
              className="pointer-events-none absolute inset-0 opacity-90"
              style={{
                background:
                  "radial-gradient(70% 100% at 50% 0%, rgba(155,253,92,0.16) 0%, transparent 65%), radial-gradient(60% 90% at 50% 100%, rgba(45,212,191,0.10) 0%, transparent 60%)",
              }}
            />
            <div aria-hidden className="grid-lines absolute inset-0 opacity-40" />
            <div className="relative mx-auto flex max-w-2xl flex-col items-center gap-6">
              <AccentPill>
                <Timer aria-hidden className="size-3.5" />
                Your report in a few minutes
              </AccentPill>
              <h2 id="final-heading" className="text-3xl font-semibold leading-tight sm:text-5xl">
                Find out what&apos;s stopping Google from showing your site.
              </h2>
              <p className="max-w-xl text-base leading-relaxed text-fog-400 sm:text-lg">
                Your free report takes a few minutes. No card, no AI key.
              </p>
              <div className="mt-2 flex w-full justify-center">
                <SessionSwitch visitor={<UrlForm inputId="url-final" />} signedIn={<DashboardCta />} />
              </div>
              <p className="text-xs text-fog-500">
                Questions first? Email{" "}
                <a
                  href="mailto:hello@huiformula.com"
                  className="text-fog-300 underline decoration-accent-500/40 underline-offset-4 transition-colors hover:text-accent-400"
                >
                  hello@huiformula.com
                </a>
              </p>
            </div>
          </div>
        </Reveal>
      </div>
    </section>
  );
}
