"use client";

import { useEffect, useRef, useState, type ElementType, type ReactNode } from "react";

/**
 * Fades and lifts its content in when it scrolls into view (design.md §5). Content is in the DOM
 * from the first render; a <noscript> rule in the root layout shows it when JS is off, and
 * reduced-motion users get it without the transition (globals.css).
 */
export function Reveal({
  children,
  as: Tag = "div",
  className,
  delay = 0,
  y = 24,
}: {
  children: ReactNode;
  as?: ElementType;
  className?: string;
  /** Milliseconds, for staggering siblings. */
  delay?: number;
  /** Starting offset in px. */
  y?: number;
}) {
  const ref = useRef<HTMLElement>(null);
  const [shown, setShown] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setShown(true);
      return;
    }
    const io = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          setShown(true);
          io.disconnect();
        }
      },
      { rootMargin: "0px 0px -10% 0px", threshold: 0.05 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  return (
    <Tag
      ref={ref}
      data-reveal={shown ? "shown" : "hidden"}
      className={className}
      style={{ "--reveal-y": `${y}px`, transitionDelay: delay ? `${delay}ms` : undefined } as React.CSSProperties}
    >
      {children}
    </Tag>
  );
}
