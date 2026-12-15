import type { Metadata } from "next";
import { Inter, JetBrains_Mono } from "next/font/google";
import "./globals.css";
import { SiteHeader } from "@/components/site-header";
import { SiteFooter } from "@/components/site-footer";

const inter = Inter({
  variable: "--font-inter",
  subsets: ["latin"],
});

const jetbrains = JetBrains_Mono({
  variable: "--font-jetbrains",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "HUI: your website's SEO, handled every day",
  description:
    "HUI audits your site, fixes what's broken with your approval, writes and publishes articles, and checks Google Search Console every day. Start with a free SEO audit.",
};

/** Fixed page backdrop: grid, three soft glows, grain and a vignette (design.md §2). */
function Backdrop() {
  return (
    <div aria-hidden data-backdrop className="pointer-events-none fixed inset-0 -z-10 overflow-hidden">
      <div className="absolute inset-0 bg-ink-950" />
      <div className="grid-lines mask-fade-y absolute inset-0 opacity-70" />
      <div
        className="absolute -top-[22rem] left-1/2 size-[46rem] -translate-x-1/2 rounded-full blur-[140px]"
        style={{ background: "radial-gradient(circle, rgba(155,253,92,0.20) 0%, rgba(155,253,92,0) 70%)" }}
      />
      <div
        className="absolute -right-40 top-1/3 size-[36rem] rounded-full blur-[150px]"
        style={{ background: "radial-gradient(circle, rgba(45,212,191,0.14) 0%, rgba(45,212,191,0) 70%)" }}
      />
      <div
        className="absolute -left-52 bottom-0 size-[34rem] rounded-full blur-[150px]"
        style={{ background: "radial-gradient(circle, rgba(56,189,248,0.10) 0%, rgba(56,189,248,0) 70%)" }}
      />
      <div className="noise absolute inset-0 opacity-[0.035] mix-blend-overlay" />
      <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_center,transparent_35%,rgba(4,7,10,0.9)_100%)]" />
    </div>
  );
}

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={`${inter.variable} ${jetbrains.variable} h-full antialiased`}>
      <body className="flex min-h-full flex-col bg-ink-950 font-sans text-fog-200">
        <noscript>
          <style>{`[data-reveal]{opacity:1!important;transform:none!important}`}</style>
        </noscript>
        <a
          href="#main"
          className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[100] focus:rounded-full focus:bg-accent-500 focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-ink-950"
        >
          Skip to content
        </a>
        <Backdrop />
        <div data-marketing-chrome className="contents">
          <SiteHeader />
        </div>
        <div id="main" className="flex flex-1 flex-col pt-[var(--nav-height)]">
          {children}
        </div>
        <div data-marketing-chrome className="contents">
          <SiteFooter />
        </div>
      </body>
    </html>
  );
}
