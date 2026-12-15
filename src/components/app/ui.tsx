import { cn } from "cn";
import { AlertTriangle, CheckCircle2, Info, XCircle } from "lucide-react";
import type { ReactNode } from "react";
import { scoreHue } from "@/components/report/labels";

/*
 * App (signed-in) surface kit. Flat panels with one hairline, no glass, no gradients, no glow.
 * Elevation is borders only; shadows are reserved for things that float (the mobile drawer).
 */

/** Padding of every app page's <main>. */
export const APP_PAD = "px-4 py-6 sm:px-6 lg:px-10 lg:py-8";

export const PANEL = "rounded-2xl border border-ink-700 bg-ink-900";
/** Rows inside a panel: hairline dividers from the same neutral ramp. */
export const DIVIDE = "divide-y divide-ink-700/80";

export const TEXT_LINK =
  "font-medium text-accent-400 underline-offset-4 transition-colors duration-150 hover:text-accent-300 hover:underline";

export const INPUT =
  "h-9 rounded-lg border border-ink-600 bg-ink-950 px-3 text-sm text-fog-100 outline-none transition-[border-color] duration-150 placeholder:text-fog-600 hover:border-ink-500 focus-visible:border-accent-500/60";

export const SELECT = cn(INPUT, "pr-8");

/** A native checkbox drawn as a switch. Pair it with role="switch". */
export const SWITCH =
  "relative mt-0.5 h-5 w-9 shrink-0 cursor-pointer appearance-none rounded-full border border-ink-500 bg-ink-700 transition-colors duration-150 before:absolute before:left-0.5 before:top-1/2 before:size-3.5 before:-translate-y-1/2 before:rounded-full before:bg-fog-300 before:transition-transform before:duration-150 checked:border-accent-500 checked:bg-accent-500 checked:before:translate-x-4 checked:before:bg-ink-950 disabled:cursor-not-allowed disabled:opacity-50";

/** Bright, readable score color on the ink canvas (red at 0, green at 100). */
export function scoreColor(score: number): string {
  return `oklch(0.8 0.15 ${scoreHue(score)})`;
}

/** Page title block for app pages: h1, a one-line description, and actions aligned right on sm+. */
export function AppPageHeader({
  title,
  description,
  actions,
  eyebrow,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  eyebrow?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
      <div className="min-w-0 space-y-1.5">
        {eyebrow ? <div className="text-sm text-fog-400">{eyebrow}</div> : null}
        <h1 className="break-all text-2xl font-semibold leading-tight tracking-[-0.02em] sm:text-[1.75rem]">{title}</h1>
        {description ? <p className="max-w-2xl text-sm leading-relaxed text-fog-400">{description}</p> : null}
      </div>
      {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  );
}

/** A titled panel. `title` renders as h2 unless `level` says otherwise. */
export function Panel({
  title,
  description,
  action,
  children,
  className,
  bodyClassName,
  level = 2,
  id,
  label,
}: {
  title?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  children?: ReactNode;
  className?: string;
  bodyClassName?: string;
  level?: 2 | 3;
  id?: string;
  /** aria-label for the section when it has no visible title. */
  label?: string;
}) {
  const H = level === 2 ? "h2" : "h3";
  const headingId = id ? `${id}-title` : undefined;
  return (
    <section
      id={id}
      aria-label={title ? undefined : label}
      aria-labelledby={title && headingId ? headingId : undefined}
      className={cn(PANEL, "scroll-mt-6", className)}
    >
      {title ? (
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-ink-700/80 px-5 py-4">
          <div className="min-w-0 space-y-0.5">
            <H id={headingId} className="text-[15px] font-semibold tracking-[-0.01em]">{title}</H>
            {description ? <p className="text-[13px] leading-relaxed text-fog-400">{description}</p> : null}
          </div>
          {action ? <div className="flex shrink-0 items-center gap-2">{action}</div> : null}
        </div>
      ) : null}
      <div className={cn("px-5 py-4", bodyClassName)}>{children}</div>
    </section>
  );
}

export type Tone = "neutral" | "success" | "warning" | "danger" | "info" | "accent";

const BADGE_TONE: Record<Tone, string> = {
  neutral: "border-ink-600 bg-ink-800 text-fog-300",
  success: "border-emerald-400/25 bg-emerald-400/10 text-emerald-300",
  warning: "border-amber-400/25 bg-amber-400/10 text-amber-300",
  danger: "border-rose-400/25 bg-rose-400/10 text-rose-300",
  info: "border-sky-400/25 bg-sky-400/10 text-sky-300",
  accent: "border-accent-500/25 bg-accent-500/10 text-accent-300",
};

const DOT_TONE: Record<Tone, string> = {
  neutral: "bg-fog-500",
  success: "bg-emerald-400",
  warning: "bg-amber-400",
  danger: "bg-rose-400",
  info: "bg-sky-400",
  accent: "bg-accent-500",
};

export function Badge({ tone = "neutral", dot = false, children, className }: { tone?: Tone; dot?: boolean; children: ReactNode; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-medium", BADGE_TONE[tone], className)}>
      {dot ? <span aria-hidden className={cn("size-1.5 rounded-full", DOT_TONE[tone])} /> : null}
      {children}
    </span>
  );
}

export function StatusDot({ tone, className }: { tone: Tone; className?: string }) {
  return <span aria-hidden className={cn("inline-block size-2 shrink-0 rounded-full", DOT_TONE[tone], className)} />;
}

const NOTICE_TONE: Record<Exclude<Tone, "accent" | "neutral">, { box: string; icon: typeof Info }> = {
  info: { box: "border-sky-400/20 bg-sky-400/[0.06] text-fog-200 [&_[data-icon]]:text-sky-300", icon: Info },
  success: { box: "border-emerald-400/20 bg-emerald-400/[0.06] text-fog-200 [&_[data-icon]]:text-emerald-300", icon: CheckCircle2 },
  warning: { box: "border-amber-400/25 bg-amber-400/[0.07] text-fog-200 [&_[data-icon]]:text-amber-300", icon: AlertTriangle },
  danger: { box: "border-rose-400/25 bg-rose-400/[0.07] text-fog-200 [&_[data-icon]]:text-rose-300", icon: XCircle },
};

/** Inline banner: an icon, an optional bold first line, then detail. Errors and warnings say what to do next. */
export function Notice({
  tone = "info",
  title,
  children,
  role,
  action,
  className,
}: {
  tone?: "info" | "success" | "warning" | "danger";
  title?: ReactNode;
  children?: ReactNode;
  role?: "alert" | "status";
  action?: ReactNode;
  className?: string;
}) {
  const { box, icon: Icon } = NOTICE_TONE[tone];
  return (
    <div role={role} className={cn("flex items-start gap-3 rounded-xl border px-4 py-3 text-sm", box, className)}>
      <Icon data-icon aria-hidden className="mt-0.5 size-4 shrink-0" />
      <div className="min-w-0 flex-1 space-y-0.5 leading-relaxed">
        {title ? <p className="font-medium text-fog-100">{title}</p> : null}
        {children ? <div className={title ? "text-fog-300" : undefined}>{children}</div> : null}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}

/** For an empty list or a section with nothing yet: what it is, and what to do. */
export function EmptyState({ icon: Icon, title, children, action, className }: { icon?: typeof Info; title: ReactNode; children?: ReactNode; action?: ReactNode; className?: string }) {
  return (
    <div className={cn("flex flex-col items-start gap-3 rounded-2xl border border-dashed border-ink-600 px-5 py-8 sm:px-8", className)}>
      {Icon ? (
        <span className="flex size-9 items-center justify-center rounded-lg border border-ink-600 bg-ink-800 text-fog-300">
          <Icon aria-hidden className="size-4" />
        </span>
      ) : null}
      <div className="space-y-1">
        <p className="text-[15px] font-semibold text-fog-100">{title}</p>
        {children ? <div className="max-w-xl text-sm leading-relaxed text-fog-400">{children}</div> : null}
      </div>
      {action}
    </div>
  );
}

/**
 * The score ring: the app's one signature element. `null` is never drawn as 0: the ring stays
 * empty and the center says so.
 */
export function ScoreRing({ value, size = 64, stroke, label, className }: { value: number | null; size?: number; stroke?: number; label?: string; className?: string }) {
  const sw = stroke ?? Math.max(4, Math.round(size / 12));
  const r = (size - sw) / 2;
  const c = 2 * Math.PI * r;
  const pct = value === null ? 0 : Math.max(0, Math.min(100, value)) / 100;
  const color = value === null ? undefined : scoreColor(value);
  return (
    <span
      role="img"
      aria-label={label ?? (value === null ? "No score" : `Score ${value} out of 100`)}
      className={cn("relative inline-flex shrink-0 items-center justify-center", className)}
      style={{ width: size, height: size }}
    >
      <svg aria-hidden width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="-rotate-90">
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--color-ink-700)" strokeWidth={sw} />
        {value !== null ? (
          <circle
            cx={size / 2}
            cy={size / 2}
            r={r}
            fill="none"
            stroke={color}
            strokeWidth={sw}
            strokeLinecap="round"
            strokeDasharray={`${c * pct} ${c}`}
          />
        ) : null}
      </svg>
      <span
        aria-hidden
        className="absolute inset-0 flex items-center justify-center font-semibold tabular-nums tracking-[-0.02em]"
        style={{ color: color ?? "var(--color-fog-500)", fontSize: value === null ? Math.max(11, size * 0.18) : size * 0.32 }}
      >
        {value === null ? "n/a" : value}
      </span>
    </span>
  );
}

/** A thin horizontal meter for 0–100 values (category scores). */
export function Meter({ value, className }: { value: number | null; className?: string }) {
  return (
    <span aria-hidden className={cn("block h-1 w-full overflow-hidden rounded-full bg-ink-700", className)}>
      {value !== null ? (
        <span className="block h-full rounded-full" style={{ width: `${Math.max(2, Math.min(100, value))}%`, backgroundColor: scoreColor(value) }} />
      ) : null}
    </span>
  );
}

/** Label/value rows for settings-style details. */
export function DetailList({ children, className }: { children: ReactNode; className?: string }) {
  return <dl className={cn("grid grid-cols-[minmax(7rem,auto)_1fr] gap-x-6 gap-y-2.5 text-sm", className)}>{children}</dl>;
}

export function Detail({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <>
      <dt className="text-fog-400">{label}</dt>
      <dd className="min-w-0 break-words text-fog-100">{children}</dd>
    </>
  );
}
