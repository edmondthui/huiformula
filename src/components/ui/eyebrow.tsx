import { cn } from "cn";
import type { ReactNode } from "react";

/** Small accent dot with a pinging halo. */
export function PingDot({ className }: { className?: string }) {
  return (
    <span aria-hidden className={cn("relative flex size-1.5 shrink-0", className)}>
      <span className="absolute inline-flex size-full animate-ping rounded-full bg-accent-400 opacity-75 motion-reduce:animate-none" />
      <span className="relative inline-flex size-1.5 rounded-full bg-accent-500" />
    </span>
  );
}

/** Glass pill with a ping dot: sits above every section heading. */
export function Eyebrow({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span className={cn("glass inline-flex items-center gap-2 rounded-full px-3.5 py-1.5 text-xs font-medium tracking-wide text-fog-200", className)}>
      <PingDot />
      {children}
    </span>
  );
}

/** Accent-tinted pill (closing CTA, featured nav link). */
export function AccentPill({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-2 rounded-full border border-accent-500/25 bg-accent-500/10 px-3.5 py-1.5 text-xs text-accent-300", className)}>
      {children}
    </span>
  );
}

/** Small rounded tag, e.g. a technology or category. */
export function Tag({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 rounded-full border border-ink-600/80 bg-ink-800/60 px-2.5 py-1 text-[11px] font-medium text-fog-300 transition-colors duration-300 hover:border-accent-500/40 hover:text-accent-300", className)}>
      {children}
    </span>
  );
}
