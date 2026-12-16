"use client";

import { X } from "lucide-react";
import { usePathname } from "next/navigation";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { AddSiteForm } from "@/components/dashboard/add-site-form";

/**
 * "Add a site" trigger that opens the add-site form in a modal <dialog> over the current page,
 * wherever it sits (sidebar, dashboard header). Each opening mounts a fresh form (no stale
 * address or refusal from last time). The sidebar stays mounted across navigation, so the dialog
 * closes itself when the route changes (a started add opens the site's audit).
 */
export function AddSiteButton({ className, children }: { className?: string; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const fieldId = useId();
  const pathname = usePathname();
  const [opened, setOpened] = useState(0);

  useEffect(() => {
    if (ref.current?.open) ref.current.close();
  }, [pathname]);

  const open = () => {
    setOpened((n) => n + 1);
    ref.current?.showModal();
  };

  return (
    <>
      <button type="button" aria-haspopup="dialog" onClick={open} className={className}>
        {children}
      </button>
      <dialog
        ref={ref}
        aria-label="Add a site"
        // A click on the backdrop lands on the <dialog> itself; clicks on the form land on its children.
        onClick={(e) => {
          if (e.target === e.currentTarget) e.currentTarget.close();
        }}
        className="mx-auto mb-auto mt-[min(18vh,10rem)] w-[calc(100%-2rem)] max-w-lg overflow-visible bg-transparent p-0 text-left backdrop:bg-ink-950/70 backdrop:backdrop-blur-[2px] motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-bottom-4 motion-safe:duration-200"
      >
        {opened > 0 ? (
          <div className="relative">
            {/* autoFocus: showModal focuses the address field, so the user can type straight away. */}
            <AddSiteForm key={opened} fieldId={fieldId} autoFocus />
            <button
              type="button"
              aria-label="Close"
              onClick={() => ref.current?.close()}
              className="absolute right-3 top-3 flex size-8 items-center justify-center rounded-lg text-fog-500 transition-colors duration-150 hover:bg-ink-800 hover:text-fog-100"
            >
              <X aria-hidden className="size-4" />
            </button>
          </div>
        ) : null}
      </dialog>
    </>
  );
}
