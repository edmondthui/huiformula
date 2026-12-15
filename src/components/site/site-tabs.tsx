"use client";

import { cn } from "cn";
import { CalendarClock, FileText, Inbox, LayoutDashboard, Settings, TrendingUp } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";

const TABS = [
  { label: "Overview", path: "", icon: LayoutDashboard },
  { label: "Rankings", path: "/rankings", icon: TrendingUp },
  { label: "Daily loop", path: "/loop", icon: CalendarClock },
  { label: "Review queue", path: "/queue", icon: Inbox },
  { label: "Articles", path: "/articles", icon: FileText },
  { label: "Settings", path: "/settings", icon: Settings },
] as const;

/** Tab bar for a site workspace. Carries no user data; only the site id and the current path. */
export function SiteTabs({ siteId }: { siteId: string }) {
  const pathname = usePathname().replace(/\/$/, "");
  const base = `/sites/${siteId}`;
  return (
    <nav aria-label="Site sections" className="-mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0">
      <ul className="flex gap-1 border-b border-ink-700">
        {TABS.map((tab) => {
          const href = `${base}${tab.path}`;
          // A tab stays current on its sub-pages (an article under Articles); Overview only on its own path.
          const active = pathname === href || (tab.path !== "" && pathname.startsWith(`${href}/`));
          const Icon = tab.icon;
          return (
            <li key={tab.label}>
              <Link
                href={href}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "-mb-px flex items-center gap-2 whitespace-nowrap border-b-2 px-3 pb-3 pt-1 text-sm font-medium transition-colors duration-150",
                  active ? "border-accent-500 text-fog-100" : "border-transparent text-fog-400 hover:border-ink-500 hover:text-fog-100",
                )}
              >
                <Icon aria-hidden className={cn("size-4", active ? "text-accent-400" : "text-fog-500")} />
                {tab.label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
