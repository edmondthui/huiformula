import { cn } from "cn";
import type { ReactNode } from "react";
import { Reveal } from "@/components/reveal";
import { Eyebrow } from "./eyebrow";

/**
 * Section heading block (design.md §3): eyebrow pill, h2 (optionally with a muted second clause),
 * intro paragraph, and an optional action that sits right-aligned on md+ when left-aligned.
 */
export function SectionHeading({
  id,
  eyebrow,
  title,
  muted,
  intro,
  action,
  align = "left",
}: {
  id?: string;
  eyebrow: ReactNode;
  title: ReactNode;
  /** Second clause of the heading, shown in fog-400. */
  muted?: ReactNode;
  intro?: ReactNode;
  action?: ReactNode;
  align?: "left" | "center";
}) {
  const center = align === "center";
  return (
    <div className={cn("flex flex-col gap-5", center ? "items-center text-center" : "items-start md:flex-row md:items-end md:justify-between")}>
      <div className={cn("flex max-w-2xl flex-col gap-5", center && "items-center")}>
        <Reveal><Eyebrow>{eyebrow}</Eyebrow></Reveal>
        <Reveal delay={60}>
          <h2 id={id} className="text-3xl font-semibold leading-[1.12] sm:text-4xl lg:text-[2.75rem]">
            {title}
            {muted ? <> <span className="text-fog-400">{muted}</span></> : null}
          </h2>
        </Reveal>
        {intro ? (
          <Reveal delay={120}>
            <p className="text-base leading-relaxed text-fog-400 sm:text-lg">{intro}</p>
          </Reveal>
        ) : null}
      </div>
      {action ? <Reveal delay={180}>{action}</Reveal> : null}
    </div>
  );
}

/** Standard section wrapper: vertical rhythm + container. */
export function Section({
  children,
  className,
  wide = false,
  ...rest
}: React.ComponentProps<"section"> & { wide?: boolean }) {
  return (
    <section className={cn("relative py-24 sm:py-32", className)} {...rest}>
      <div className={cn("mx-auto w-full px-5 md:px-8", wide ? "max-w-[88rem]" : "max-w-7xl")}>{children}</div>
    </section>
  );
}

/** Top of an inner page: eyebrow pill, h1 and intro, in the section-heading format. */
export function PageHeader({ eyebrow, title, intro, children }: { eyebrow: ReactNode; title: ReactNode; intro?: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-start gap-5">
      <Eyebrow>{eyebrow}</Eyebrow>
      <h1 className="text-4xl font-semibold leading-[1.08] tracking-[-0.035em] sm:text-5xl">{title}</h1>
      {intro ? <p className="max-w-2xl text-base leading-relaxed text-fog-400 sm:text-lg">{intro}</p> : null}
      {children}
    </div>
  );
}
