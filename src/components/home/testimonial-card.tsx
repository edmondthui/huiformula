import Image from "next/image";
import type { Testimonial } from "@/content/proof";

/** A real customer quote, always shown with the person's photo and their company's logo. */
export function TestimonialCard({ t }: { t: Testimonial }) {
  return (
    <figure className="card-hairline glass relative flex h-full flex-col overflow-hidden rounded-2xl p-5">
      <div aria-hidden className="pointer-events-none absolute inset-0 opacity-70" style={{ background: "radial-gradient(80% 120% at 50% 0%, #9bfd5c1f 0%, transparent 70%)" }} />
      {t.metric ? (
        <p className="relative mb-4">
          <span className="block text-3xl font-bold tabular-nums text-accent-400">{t.metric.value}</span>
          <span className="text-sm text-fog-500">{t.metric.label}</span>
        </p>
      ) : null}
      <blockquote className="relative text-pretty text-base font-medium leading-relaxed text-fog-100">&ldquo;{t.quote}&rdquo;</blockquote>
      <figcaption className="relative mt-6 flex items-center gap-3">
        <Image src={t.photoSrc} alt={t.name} width={40} height={40} className="size-10 rounded-full object-cover" />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-fog-100">{t.name}</p>
          <p className="text-xs text-fog-500">{t.role}, {t.company}</p>
        </div>
        <Image src={t.logoSrc} alt={`${t.company} logo`} width={96} height={32} className="h-6 w-auto max-w-24 object-contain" />
      </figcaption>
    </figure>
  );
}
