/** `90 MB`, `3.2 GB`: in steps of 1024, with a decimal below 10. */
export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${unit > 0 && value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/**
 * Duration in milliseconds as a short label:
 * `0` → `0s`; `1–999 ms` → `<1s`; `< 60 s` → `42s`; `< 60 m` → `2m 15s` or `5m`; `≥ 60 m` → `1h 12m` or `2h`.
 */
export function formatDurationMs(ms: number): string {
  const clamped = Math.max(0, ms);
  if (clamped === 0) return "0s";
  if (clamped < 1000) return "<1s";
  const totalSeconds = Math.floor(clamped / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) {
    const s = totalSeconds % 60;
    return s === 0 ? `${totalMinutes}m` : `${totalMinutes}m ${s}s`;
  }
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Duration in milliseconds in full words for screen readers (never reads `1m` as `1 meter`). */
export function formatDurationMsLong(ms: number): string {
  const clamped = Math.max(0, ms);
  if (clamped === 0) return "0 seconds";
  if (clamped < 1000) return "less than 1 second";
  const totalSeconds = Math.floor(clamped / 1000);
  if (totalSeconds < 60) return plural(totalSeconds, "second", "seconds");
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) {
    const s = totalSeconds % 60;
    return s === 0
      ? plural(totalMinutes, "minute", "minutes")
      : `${plural(totalMinutes, "minute", "minutes")} ${plural(s, "second", "seconds")}`;
  }
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return m === 0 ? plural(h, "hour", "hours") : `${plural(h, "hour", "hours")} ${plural(m, "minute", "minutes")}`;
}

/**
 * Whole-number percentage of `part` out of `total`.
 * Returns 0 only when `part <= 0`, and 100 only when `part >= total`; any strict fraction rounds into `1..99`
 * so 199/200 never shows as 100% and 1/300 never shows as 0%.
 */
export function percentOf(part: number, total: number): number {
  if (total <= 0 || part <= 0) return 0;
  if (part >= total) return 100;
  return Math.min(99, Math.max(1, Math.round((part / total) * 100)));
}
