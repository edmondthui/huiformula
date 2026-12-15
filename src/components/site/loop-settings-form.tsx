"use client";

import { useState, useSyncExternalStore, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { SELECT, SWITCH } from "@/components/app/ui";
import { saveLoopSettings } from "@/app/(app)/sites/[siteId]/loop/actions";

const HOURS = Array.from({ length: 24 }, (_, h) => h);
const label = (h: number) => `${String(h).padStart(2, "0")}:00`;

const noSubscribe = () => () => {};
/** The viewer's own IANA zone; null during server render so the markup matches on hydration. */
function useBrowserZone(): string | null {
  return useSyncExternalStore(noSubscribe, () => Intl.DateTimeFormat().resolvedOptions().timeZone || null, () => null);
}

export function LoopSettingsForm({
  siteId,
  initial,
  timezones,
}: {
  siteId: string;
  initial: { enabled: boolean; timezone: string; dailyHour: number; everEnabled: boolean };
  timezones: string[];
}) {
  const [enabled, setEnabled] = useState(initial.enabled);
  const [dailyHour, setDailyHour] = useState(initial.dailyHour);
  const [pending, startTransition] = useTransition();
  const browserZone = useBrowserZone();
  const myZone = browserZone && timezones.includes(browserZone) ? browserZone : null;
  // The hour is read in the viewer's own timezone: a site never scheduled starts from it instead of
  // UTC. A saved schedule keeps its zone (the server runs it at that hour there) until changed.
  const [chosenZone, setChosenZone] = useState<string | null>(initial.everEnabled ? initial.timezone : null);
  const timezone = chosenZone ?? myZone ?? initial.timezone;

  return (
    <form
      className="h-full space-y-5 rounded-2xl border border-ink-700 bg-ink-900 px-5 py-5"
      onSubmit={(e) => {
        e.preventDefault();
        startTransition(() => saveLoopSettings(siteId, { enabled, timezone, dailyHour }));
      }}
    >
      <label className="flex cursor-pointer items-start justify-between gap-4">
        <span className="space-y-0.5">
          <span className="block text-[15px] font-semibold text-fog-100">Run a daily check on this site</span>
          <span className="block text-[13px] text-fog-400">HUI crawls the site, compares it with yesterday and emails you what changed.</span>
        </span>
        <input type="checkbox" role="switch" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} className={SWITCH} />
      </label>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="space-y-1.5 text-sm">
          <span className="font-medium text-fog-200">Time of day</span>
          <select className={`${SELECT} block w-full`} value={dailyHour} onChange={(e) => setDailyHour(Number(e.target.value))}>
            {HOURS.map((h) => (
              <option key={h} value={h}>
                {label(h)}
              </option>
            ))}
          </select>
        </label>
        <div className="space-y-1.5 text-sm">
          <label className="block space-y-1.5">
            <span className="block font-medium text-fog-200">Timezone</span>
            <select className={`${SELECT} block w-full`} value={timezone} onChange={(e) => setChosenZone(e.target.value)}>
              {timezones.map((z) => (
                <option key={z} value={z}>
                  {z === myZone ? `${z} (your timezone)` : z}
                </option>
              ))}
            </select>
          </label>
          {myZone && timezone !== myZone ? (
            <button
              type="button"
              onClick={() => setChosenZone(myZone)}
              className="text-xs font-medium text-accent-400 transition-colors duration-150 hover:text-accent-300"
            >
              Use my timezone ({myZone})
            </button>
          ) : null}
        </div>
      </div>
      <Button type="submit" size="nav" disabled={pending}>
        {pending ? "Saving" : "Save schedule"}
      </Button>
    </form>
  );
}
