"use client";

import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { SELECT, SWITCH } from "@/components/app/ui";
import { saveLoopSettings } from "@/app/(app)/sites/[siteId]/loop/actions";

const HOURS = Array.from({ length: 24 }, (_, h) => h);
const label = (h: number) => `${String(h).padStart(2, "0")}:00`;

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
  const [timezone, setTimezone] = useState(initial.timezone);
  const [dailyHour, setDailyHour] = useState(initial.dailyHour);
  const [touchedZone, setTouchedZone] = useState(false);
  const [pending, startTransition] = useTransition();

  function toggle(next: boolean) {
    setEnabled(next);
    // First enable: start from the browser's own zone instead of UTC, unless the user already chose one.
    if (next && !initial.everEnabled && !touchedZone) {
      const browser = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (browser && timezones.includes(browser)) setTimezone(browser);
    }
  }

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
        <input type="checkbox" role="switch" checked={enabled} onChange={(e) => toggle(e.target.checked)} className={SWITCH} />
      </label>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="space-y-1.5 text-sm">
          <span className="font-medium text-fog-200">Time of day (site local time)</span>
          <select className={`${SELECT} block w-full`} value={dailyHour} onChange={(e) => setDailyHour(Number(e.target.value))}>
            {HOURS.map((h) => (
              <option key={h} value={h}>
                {label(h)}
              </option>
            ))}
          </select>
        </label>
        <label className="space-y-1.5 text-sm">
          <span className="font-medium text-fog-200">Timezone</span>
          <select
            className={`${SELECT} block w-full`}
            value={timezone}
            onChange={(e) => {
              setTouchedZone(true);
              setTimezone(e.target.value);
            }}
          >
            {timezones.map((z) => (
              <option key={z} value={z}>
                {z}
              </option>
            ))}
          </select>
        </label>
      </div>
      <Button type="submit" size="nav" disabled={pending}>
        {pending ? "Saving" : "Save schedule"}
      </Button>
    </form>
  );
}
