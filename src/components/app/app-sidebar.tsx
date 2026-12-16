"use client";

import { cn } from "cn";
import { CreditCard, Globe, KeyRound, LayoutGrid, Menu, Plus, UserRound, X } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { Brand } from "@/components/brand";
import { AddSiteButton } from "@/components/dashboard/add-site-button";

export type SidebarSite = { id: string; domain: string };

const ITEM =
  "group relative flex h-9 items-center gap-2.5 rounded-lg px-2.5 text-sm transition-colors duration-150 outline-offset-0";
const ITEM_IDLE = "text-fog-400 hover:bg-ink-800 hover:text-fog-100";
const ITEM_ACTIVE = "bg-ink-800 text-fog-100 before:absolute before:inset-y-2 before:-left-3 before:w-0.5 before:rounded-full before:bg-accent-500";

function NavLink({ href, icon: Icon, active, children, onNavigate }: { href: string; icon: typeof Globe; active: boolean; children: ReactNode; onNavigate?: () => void }) {
  return (
    <Link href={href} onClick={onNavigate} aria-current={active ? "page" : undefined} className={cn(ITEM, active ? ITEM_ACTIVE : ITEM_IDLE)}>
      <Icon aria-hidden className={cn("size-4 shrink-0", active ? "text-accent-400" : "text-fog-500 group-hover:text-fog-300")} />
      <span className="truncate">{children}</span>
    </Link>
  );
}

function GroupLabel({ children }: { children: ReactNode }) {
  return <p className="px-2.5 pb-1.5 pt-5 text-xs font-medium text-fog-500">{children}</p>;
}

/** Site links. The list arrives later (it reads the session), so it is its own client piece. */
export function SidebarSiteLinks({ sites, onNavigate }: { sites: SidebarSite[]; onNavigate?: () => void }) {
  const pathname = usePathname();
  if (sites.length === 0) return null;
  return (
    <ul className="space-y-0.5">
      {sites.map((s) => {
        const href = `/sites/${s.id}`;
        const active = pathname === href || pathname.startsWith(`${href}/`);
        return (
          <li key={s.id}>
            <NavLink href={href} icon={Globe} active={active} onNavigate={onNavigate}>
              {s.domain}
            </NavLink>
          </li>
        );
      })}
    </ul>
  );
}

function SidebarBody({ sitesSlot, onNavigate }: { sitesSlot: ReactNode; onNavigate?: () => void }) {
  const pathname = usePathname();
  return (
    <nav aria-label="App" className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 pb-4">
      <ul className="space-y-0.5">
        <li>
          <NavLink href="/dashboard" icon={LayoutGrid} active={pathname === "/dashboard"} onNavigate={onNavigate}>
            All sites
          </NavLink>
        </li>
      </ul>
      <GroupLabel>Sites</GroupLabel>
      {sitesSlot}
      {/* Opens the add-site dialog in place. The mobile drawer stays open behind the modal and
          closes itself when the add navigates to the audit's progress page. */}
      <AddSiteButton className={cn(ITEM, "mt-0.5 w-full cursor-pointer text-fog-500 hover:bg-ink-800 hover:text-fog-100")}>
        <Plus aria-hidden className="size-4 shrink-0" />
        Add a site
      </AddSiteButton>
      <GroupLabel>Account</GroupLabel>
      <ul className="space-y-0.5">
        <li>
          <NavLink href="/dashboard/billing" icon={CreditCard} active={pathname.startsWith("/dashboard/billing")} onNavigate={onNavigate}>
            Billing
          </NavLink>
        </li>
        <li>
          <NavLink href="/account/ai" icon={KeyRound} active={pathname.startsWith("/account/ai")} onNavigate={onNavigate}>
            AI key
          </NavLink>
        </li>
        <li>
          <NavLink href="/account" icon={UserRound} active={pathname === "/account"} onNavigate={onNavigate}>
            Account
          </NavLink>
        </li>
      </ul>
    </nav>
  );
}

function SidebarFoot() {
  return (
    <div className="border-t border-ink-700/80 px-5 py-4 text-xs text-fog-500">
      <a href="mailto:hello@huiformula.com" className="transition-colors duration-150 hover:text-fog-200">
        Help: hello@huiformula.com
      </a>
    </div>
  );
}

/**
 * Desktop: a fixed sidebar. Below lg: a top bar with a Menu button that opens the same nav as a
 * drawer. Navigating closes the drawer; so does Escape.
 */
export function AppSidebar({ sitesSlot }: { sitesSlot: ReactNode }) {
  const pathname = usePathname();
  const [openOn, setOpenOn] = useState<string | null>(null);
  const open = openOn === pathname;
  const close = () => setOpenOn(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenOn(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  return (
    <>
      {/* Desktop sidebar */}
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-60 flex-col border-r border-ink-700/80 bg-ink-900 lg:flex">
        <div className="flex h-14 shrink-0 items-center px-5">
          <Brand />
        </div>
        <SidebarBody sitesSlot={sitesSlot} />
        <SidebarFoot />
      </aside>

      {/* Mobile top bar */}
      <div className="sticky top-0 z-30 flex h-14 items-center justify-between border-b border-ink-700/80 bg-ink-900 px-4 lg:hidden">
        <Brand />
        <button
          type="button"
          aria-label={open ? "Close menu" : "Open menu"}
          aria-expanded={open}
          aria-controls="app-drawer"
          onClick={() => setOpenOn(open ? null : pathname)}
          className="flex size-10 items-center justify-center rounded-lg border border-ink-600 text-fog-200 transition-colors duration-150 hover:border-ink-500 hover:text-fog-100"
        >
          {open ? <X aria-hidden className="size-4" /> : <Menu aria-hidden className="size-4" />}
        </button>
      </div>

      {open ? (
        <div className="fixed inset-0 z-40 lg:hidden">
          <button type="button" aria-label="Close menu" tabIndex={-1} onClick={close} className="absolute inset-0 bg-ink-950/70 motion-safe:animate-in motion-safe:fade-in-0" />
          <div
            id="app-drawer"
            className="absolute inset-y-0 left-0 flex w-72 max-w-[85vw] flex-col border-r border-ink-700 bg-ink-900 shadow-[0_24px_60px_-20px_rgba(0,0,0,0.9)] motion-safe:animate-in motion-safe:slide-in-from-left-4 motion-safe:duration-200"
          >
            <div className="flex h-14 shrink-0 items-center px-5">
              <Brand />
            </div>
            <SidebarBody sitesSlot={sitesSlot} onNavigate={close} />
            <SidebarFoot />
          </div>
        </div>
      ) : null}
    </>
  );
}
