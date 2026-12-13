"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const TABS = [
  { label: "Overview", path: "" },
  { label: "Rankings", path: "/rankings" },
  { label: "Daily loop", path: "/loop" },
  { label: "Review queue", path: "/queue" },
  { label: "Articles", path: "/articles" },
  { label: "Settings", path: "/settings" },
] as const;

/** Tab bar for a site workspace. Carries no user data; only the site id and the current path. */
export function SiteTabs({ siteId }: { siteId: string }) {
  const pathname = usePathname().replace(/\/$/, "");
  const base = `/sites/${siteId}`;
  return (
    <nav aria-label="Site sections" className="-mx-1 overflow-x-auto">
      <ul className="flex gap-1 border-b">
        {TABS.map((tab) => {
          const href = `${base}${tab.path}`;
          const active = pathname === href;
          return (
            <li key={tab.label}>
              <Link
                href={href}
                aria-current={active ? "page" : undefined}
                className={`block whitespace-nowrap border-b-2 px-3 py-2 text-sm font-medium ${active ? "border-foreground text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"}`}
              >
                {tab.label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
