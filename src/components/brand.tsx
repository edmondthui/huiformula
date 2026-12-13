import Link from "next/link";

/** HUI mark + word, with the accent period (design.md §1 "Brand word"). */
export function Brand() {
  return (
    <Link href="/" aria-label="HUI home" className="group inline-flex min-w-0 items-center gap-2.5 rounded-full">
      <span
        aria-hidden
        className="flex size-8 shrink-0 select-none items-center justify-center rounded-[0.6rem] bg-gradient-to-br from-accent-400 to-accent-600 text-[15px] font-black tracking-tight text-ink-950 shadow-[0_6px_20px_-8px_rgba(155,253,92,0.7)] transition-transform duration-500 group-hover:scale-105"
      >
        H
      </span>
      <span className="truncate text-[15px] font-semibold tracking-tight text-fog-100">
        HUI<span className="text-accent-500">.</span>
      </span>
    </Link>
  );
}
