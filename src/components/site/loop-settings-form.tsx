"use client";

import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { saveLoopSettings } from "@/app/sites/[siteId]/loop/actions";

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
      className="space-y-4 rounded-xl border bg-card px-5 py-4"
      onSubmit={(e) => {
        e.preventDefault();
        startTransition(() => saveLoopSettings(siteId, { enabled, timezone, dailyHour }));
      }}
    >
      <label className="flex items-center gap-2 text-sm font-medium">
        <input type="checkbox" checked={enabled} onChange={(e) => toggle(e.target.checked)} />
        Run a daily check on this site
      </label>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="space-y-1 text-sm">
          <span className="font-medium">Time of day (site local time)</span>
          <select className="block w-full rounded-md border bg-background px-2 py-1.5" value={dailyHour} onChange={(e) => setDailyHour(Number(e.target.value))}>
            {HOURS.map((h) => (
              <option key={h} value={h}>
                {label(h)}
              </option>
            ))}
          </select>
        </label>
        <label className="space-y-1 text-sm">
          <span className="font-medium">Timezone</span>
          <select
            className="block w-full rounded-md border bg-background px-2 py-1.5"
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
      <Button type="submit" size="sm" disabled={pending}>
        {pending ? "Saving" : "Save schedule"}
      </Button>
    </form>
  );
}
