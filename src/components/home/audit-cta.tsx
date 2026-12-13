"use client";

import { cn } from "cn";
import { buttonVariants } from "@/components/ui/button";
import { HERO_URL_INPUT_ID, PRIMARY_CTA_LABEL } from "@/components/url-form";

/**
 * Repeat of the primary CTA. It does not open a second form: it brings the hero's address field
 * into view and focuses it, so there is one place to start the audit. On other pages (no hero
 * field), pass `href="/#audit"` and it links to the homepage form.
 */
export function AuditCta({ className, href = "#audit" }: { className?: string; href?: string }) {
  function onClick(e: React.MouseEvent<HTMLAnchorElement>) {
    const input = document.getElementById(HERO_URL_INPUT_ID);
    if (!input) return; // fall back to the #audit anchor
    e.preventDefault();
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    input.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "center" });
    input.focus({ preventScroll: true });
  }

  return (
    <a href={href} onClick={onClick} className={cn(buttonVariants({ variant: "cta", size: "cta" }), className)}>
      {PRIMARY_CTA_LABEL}
    </a>
  );
}
