import { formatDurationMs, formatDurationMsLong } from "@baton/shared";

export { formatDurationMs, formatDurationMsLong };

/** `2026-11-22T10:00:00.000Z` → "22 Nov, 15:30" in local time. */
export function time(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/** A setting's value as people read it. */
export function settingValue(value: unknown): string {
  if (value === null) return "never / none";
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

/** Time between two instants, short: "45s", "12m", "2h 5m". Null when either is missing. */
export function duration(from: string | null, to: string | null): string | null {
  if (!from || !to) return null;
  const s = Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 1000));
  if (s < 60) return `${s}s`;
  const min = Math.round(s / 60);
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  return min % 60 ? `${h}h ${min % 60}m` : `${h}h`;
}

/** Time of day with seconds, for log lines: "15:30:07". */
export function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

/** Whether two instants fall on the same local calendar day. */
function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/**
 * How long ago, short: "just now", "5m ago", "3h ago" (today), "yesterday 23:10", "22 Nov, 15:30", and with the year
 * once it's from another year. Under an hour it stays relative even across midnight.
 */
export function ago(iso: string | null, now = Date.now()): string {
  if (!iso) return "—";
  const then = new Date(iso);
  const today = new Date(now);
  const s = Math.round((now - then.getTime()) / 1000);
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m ago`;
  if (sameDay(then, today)) return `${Math.round(s / 3600)}h ago`;
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  const hm = then.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  if (sameDay(then, yesterday)) return `yesterday ${hm}`;
  return then.toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    ...(then.getFullYear() === today.getFullYear() ? {} : { year: "numeric" }),
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** The exact moment, for hovers: "Fri, 27 Nov 2026, 07:02:14" in local time. */
export function exactTime(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString(undefined, {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

/** Human-readable date and time in the browser's locale and time zone. */
export function localDateTime(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** Exact local date, time, seconds, and short time-zone name for tooltips. */
export function exactTimeWithZone(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString(undefined, {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZoneName: "short",
  });
}

/** Short local time-zone name (e.g. "IST", "PST", "UTC"), or "local" as fallback. */
export function localTimeZone(): string {
  try {
    const part = new Intl.DateTimeFormat(undefined, { timeZoneName: "short" })
      .formatToParts(new Date())
      .find((p) => p.type === "timeZoneName");
    return part?.value || "local";
  } catch {
    return "local";
  }
}

/** A date without a time: "27 Dec 2026". */
export function day(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}
