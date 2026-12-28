import { formatBytes, formatDurationMs } from "@baton/shared";
import type { Io } from "./context.ts";

export { formatBytes, formatDurationMs };

/** `2026-11-22T10:00:00.000Z` → `2026-11-22 15:30` in local time. */
export function formatTime(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Aligned columns for people. */
export function printTable(io: Io, header: string[], rows: string[][], empty = "(none)"): void {
  if (rows.length === 0) {
    io.out(empty);
    return;
  }
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (cells: string[]) =>
    cells
      .map((c, i) => c.padEnd(widths[i] ?? 0))
      .join("  ")
      .trimEnd();
  io.out(line(header));
  for (const r of rows) io.out(line(r));
}

export function printPairs(io: Io, pairs: [string, string][]): void {
  const width = Math.max(...pairs.map(([k]) => k.length));
  for (const [k, v] of pairs) io.out(`${k.padEnd(width)}  ${v}`);
}

export const show = (value: unknown) => (value === null ? "never/none" : typeof value === "string" ? value : JSON.stringify(value));
