import { cn } from "@/lib/utils";

/**
 * The only way numbers are shown in the report. `null` means the thing was not measured and is
 * never rendered as 0 (data honesty rule).
 */
export function Metric({ value, unit, className }: { value: number | null; unit?: string; className?: string }) {
  if (value === null) {
    return <span className={cn("font-normal italic text-muted-foreground", className)}>Not measured</span>;
  }
  return (
    <span className={cn("tabular-nums", className)}>
      {value}
      {unit ? <span className="ml-0.5 text-[0.6em] font-normal text-muted-foreground">{unit}</span> : null}
    </span>
  );
}
