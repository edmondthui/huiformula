import { AppShell } from "@/components/app/app-shell";

/**
 * One shell for every signed-in section (/dashboard, /sites/*, /account/*). Keeping it in this
 * shared route-group layout means the sidebar stays mounted when moving between sections, so its
 * site list doesn't reload (and blank out) on every click between All sites and a domain.
 */
export default function AppLayout({ children }: { children: React.ReactNode }) {
  return <AppShell>{children}</AppShell>;
}
