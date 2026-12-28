/** The export's two formats. Pure. */
import type { AuditRow } from "./chain.ts";

/** In this order, in both formats. */
export const COLUMNS = ["id", "at", "user", "via", "address", "action", "target", "data", "prevHash", "hash"] as const;

/**
 * What a spreadsheet would run as a formula starts with one of these (also their full-width forms, and a line break,
 * which some skip before the sign).
 */
const FORMULA_START = /^[=+\-@\t\r\n\uff1d\uff0b\uff0d\uff20]/;

/** One cell, always quoted; a text that could run as a formula gets `'` in front, which spreadsheets don't show. */
function cell(value: string | number | null): string {
  if (value === null) return '""';
  const text = typeof value === "string" && FORMULA_START.test(value) ? `'${value}` : String(value);
  return `"${text.replaceAll('"', '""')}"`;
}

export const csvHeader = `${COLUMNS.join(",")}\r\n`;
export const csvLine = (row: AuditRow): string => `${COLUMNS.map((c) => cell(row[c])).join(",")}\r\n`;

/** The entry exactly as stored, so that its hash can be made again from the line. */
export const jsonLine = (row: AuditRow): string => `${JSON.stringify(Object.fromEntries(COLUMNS.map((c) => [c, row[c]])))}\n`;
