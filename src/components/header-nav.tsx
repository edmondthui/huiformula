"use client";

import { cn } from "cn";
import { ArrowRight, ChartLine } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Brand } from "@/components/brand";
import { AuditCta } from "@/components/home/audit-cta";
import { buttonVariants } from "@/components/ui/button";

type NavLink = { href: string; label: string; featured?: boolean };

const LINKS: NavLink[] = [
  { href: "/case-studies", label: "Case studies", featured: true },
  { href: "/pricing", label: "Pricing" },
];

// Every link carries a 1px border (transparent unless styled) so the active state never changes its size.
const PILL = "relative inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-4 py-2 text-sm transition-colors duration-300";

function isActive(pathname: string, href: string) {
  if (href.includes("#")) return false;
  return href === "/" ? pathname === "/" : pathname.startsWith(href);
}

function NavItem({ link, active, onClick }: { link: NavLink; active: boolean; onClick?: () => void }) {
  return (
    <Link
      href={link.href}
      onClick={onClick}
      aria-current={active ? "page" : undefined}
      className={cn(
        PILL,
        link.featured
          ? cn("border-accent-500/30 text-accent-300 hover:text-accent-200", active ? "bg-accent-500/15" : "bg-accent-500/[0.07]")
          : active
            ? "border-accent-500/25 bg-accent-500/10 text-fog-100"
            : "border-transparent text-fog-400 hover:text-fog-100",
      )}
    >
      {link.featured ? <ChartLine aria-hidden className="size-3.5" /> : null}
      <span>{link.label}</span>
    </Link>
  );
}

/** Thin accent bar across the top that tracks scroll progress. */
function ScrollProgress() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let raf = 0;
    const update = () => {
      raf = 0;
      const el = ref.current;
      if (!el) return;
      const max = document.documentElement.scrollHeight - window.innerHeight;
      el.style.transform = `scaleX(${max > 0 ? Math.min(1, window.scrollY / max) : 0})`;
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
    <div
      ref={ref}
      aria-hidden
      className="fixed inset-x-0 top-0 z-[100] h-0.5 origin-left bg-gradient-to-r from-accent-500 via-accent-300 to-cyan-glow"
      style={{ transform: "scaleX(0)" }}
    />
  );
}

function Shell({ scrolled, children }: { scrolled: boolean; children: React.ReactNode }) {
  return (
    <header className="fixed inset-x-0 top-0 z-50 flex justify-center px-4 pt-3 sm:px-6">
      <nav
        aria-label="Main"
        className={cn(
          "flex w-full max-w-7xl items-center justify-between gap-3 rounded-full border px-4 py-2.5 transition-all duration-500 sm:gap-6 sm:px-5",
          scrolled ? "glass-strong shadow-[0_12px_40px_-16px_rgba(0,0,0,0.8)]" : "border-transparent bg-transparent",
        )}
      >
        {children}
      </nav>
    </header>
  );
}

export function HeaderNav({
  authPill,
  authMenuItem,
  signedIn = false,
}: {
  authPill: React.ReactNode;
  authMenuItem: React.ReactNode;
  /** Signed-in users have had their free audit: the CTA opens the dashboard instead. */
  signedIn?: boolean;
}) {
  const pathname = usePathname();
  const isHome = pathname === "/";
  const [scrolled, setScrolled] = useState(false);
  // The menu is open only on the page it was opened on, so navigating closes it.
  const [openOn, setOpenOn] = useState<string | null>(null);
  const open = openOn === pathname;
  const setOpen = (next: boolean | ((v: boolean) => boolean)) =>
    setOpenOn((typeof next === "function" ? next(open) : next) ? pathname : null);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 12);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  return (
    <>
      <ScrollProgress />
      <Shell scrolled={scrolled || open}>
        {/* Two links read as part of the brand's group; centred, they floated in empty space. */}
        <div className="flex min-w-0 items-center gap-6">
          <Brand />
          <ul className="hidden items-center gap-1 border-l border-ink-600/70 pl-5 lg:flex">
            {LINKS.map((l) => (
              <li key={l.href}><NavItem link={l} active={isActive(pathname, l.href)} /></li>
            ))}
          </ul>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {signedIn ? (
            <Link href="/dashboard" className={cn(buttonVariants({ variant: "cta", size: "nav" }), "hidden sm:inline-flex")}>
              Dashboard
              <ArrowRight aria-hidden />
            </Link>
          ) : (
            <>
              {authPill}
              <AuditCta href={isHome ? "#audit" : "/#audit"} size="nav" className="hidden lg:inline-flex" label="Free SEO audit" />
            </>
          )}
          <button
            type="button"
            aria-label={open ? "Close menu" : "Open menu"}
            aria-expanded={open}
            aria-controls="mobile-menu"
            onClick={() => setOpen((v) => !v)}
            className="flex h-10 items-center justify-center gap-2 rounded-full border border-ink-500 bg-ink-900/70 px-3 text-fog-100 backdrop-blur-md transition-colors hover:border-accent-500/40 hover:text-accent-400 lg:hidden"
          >
            <span aria-hidden className="relative flex h-3 w-4 flex-col justify-between">
              <span className={cn("block h-0.5 w-full origin-center rounded-full bg-current transition-transform duration-300", open && "translate-y-[5px] rotate-45")} />
              <span className={cn("block h-0.5 w-full rounded-full bg-current transition-opacity duration-300", open && "opacity-0")} />
              <span className={cn("block h-0.5 w-full origin-center rounded-full bg-current transition-transform duration-300", open && "-translate-y-[5px] -rotate-45")} />
            </span>
            <span className="text-sm font-medium">Menu</span>
          </button>
        </div>
      </Shell>
      {open ? (
        <div id="mobile-menu" className="fixed inset-x-4 top-[calc(var(--nav-height)+0.25rem)] z-40 sm:inset-x-6 lg:hidden">
          <div className="glass-strong mx-auto max-w-7xl rounded-3xl p-3 shadow-[0_24px_60px_-20px_rgba(0,0,0,0.9)]">
            <ul className="flex flex-col gap-1">
              {LINKS.map((l) => (
                <li key={l.href}><NavItem link={l} active={isActive(pathname, l.href)} onClick={() => setOpen(false)} /></li>
              ))}
              {signedIn ? null : <li onClick={() => setOpen(false)}>{authMenuItem}</li>}
            </ul>
            {signedIn ? (
              <Link
                href="/dashboard"
                onClick={() => setOpen(false)}
                className={cn(buttonVariants({ variant: "cta", size: "cta" }), "mt-3 w-full")}
              >
                Go to my dashboard
                <ArrowRight aria-hidden />
              </Link>
            ) : (
              <AuditCta href={isHome ? "#audit" : "/#audit"} className="mt-3 w-full" onNavigate={() => setOpen(false)} />
            )}
          </div>
        </div>
      ) : null}
    </>
  );
}

/** Rendered while the pathname resolves (dynamic routes under cacheComponents). */
export function HeaderNavFallback() {
  return (
    <Shell scrolled={false}>
      <Brand />
      <Link href="/sign-in" className="flex h-9 items-center gap-2 rounded-full border border-ink-600 px-4 text-sm text-fog-300">
        Sign in <ArrowRight aria-hidden className="size-4" />
      </Link>
    </Shell>
  );
}
