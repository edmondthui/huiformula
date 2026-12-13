import Image from "next/image";
import type { Testimonial } from "@/content/proof";

/** A real customer quote, always shown with the person's photo and their company's logo. */
export function TestimonialCard({ t }: { t: Testimonial }) {
  return (
    <figure className="flex h-full flex-col rounded-2xl border bg-card p-6">
      {t.metric ? (
        <p className="mb-4">
          <span className="block font-heading text-3xl font-semibold tabular-nums">{t.metric.value}</span>
          <span className="text-sm text-muted-foreground">{t.metric.label}</span>
        </p>
      ) : null}
      <blockquote className="text-pretty text-base leading-relaxed">&ldquo;{t.quote}&rdquo;</blockquote>
      <figcaption className="mt-6 flex items-center gap-3">
        <Image src={t.photoSrc} alt={t.name} width={48} height={48} className="size-12 rounded-full object-cover" />
        <div className="min-w-0 flex-1">
          <p className="font-medium">{t.name}</p>
          <p className="text-sm text-muted-foreground">{t.role}, {t.company}</p>
        </div>
        <Image src={t.logoSrc} alt={`${t.company} logo`} width={96} height={32} className="h-7 w-auto max-w-24 object-contain" />
      </figcaption>
    </figure>
  );
}
