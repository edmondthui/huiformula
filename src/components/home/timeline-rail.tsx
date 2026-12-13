"use client";

import { useEffect, useRef } from "react";

/** The process timeline's rail; its accent fill grows as the list scrolls past mid-screen. */
export function TimelineRail() {
  const rail = useRef<HTMLDivElement>(null);
  const fill = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      if (fill.current) fill.current.style.transform = "scaleY(1)";
      return;
    }
    let raf = 0;
    const update = () => {
      raf = 0;
      const el = rail.current;
      if (!el || !fill.current) return;
      const r = el.getBoundingClientRect();
      const mid = window.innerHeight * 0.6;
      const p = Math.min(1, Math.max(0, (mid - r.top) / Math.max(1, r.height)));
      fill.current.style.transform = `scaleY(${p})`;
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(update);
    };
    update();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, []);

  return (
    <div ref={rail} aria-hidden className="absolute bottom-6 left-[27px] top-6 w-px bg-ink-700/70 md:left-1/2 md:-translate-x-1/2">
      <div ref={fill} className="h-full w-full origin-top bg-gradient-to-b from-accent-500 via-accent-400 to-cyan-glow" style={{ transform: "scaleY(0)" }} />
    </div>
  );
}
