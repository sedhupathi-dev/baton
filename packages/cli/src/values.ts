import type { z } from "zod";

/** `key=value` arguments → an object. Values are read as JSON when they can be (numbers, null, true), else as text. */
export function parseAssignments(args: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const arg of args) {
    const eq = arg.indexOf("=");
    if (eq <= 0) throw new UsageError(`expected key=value, got "${arg}"`);
    const raw = arg.slice(eq + 1);
    let value: unknown = raw;
    try {
      value = JSON.parse(raw);
    } catch {
      // plain text
    }
    out[arg.slice(0, eq)] = value;
  }
  return out;
}

/** Checks settings on this side first, so the request is typed and mistakes are reported before anything is sent. */
export function validated<S extends z.ZodType>(schema: S, value: unknown, what: string): z.output<S> {
  const r = schema.safeParse(value);
  if (!r.success)
    throw new UsageError(`invalid ${what}: ${r.error.issues.map((i) => `${i.path.join(".") || "value"}: ${i.message}`).join("; ")}`);
  return r.data;
}

/** A mistake in how a command was called (exit code 2). */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

/**
 * `--at` → an ISO time: `HH:MM` (today, or tomorrow when that has passed, in this machine's time zone) or a full
 * date and time (`2026-11-23T09:30`, `2026-11-23T09:30:00Z`).
 */
export function parseAt(text: string, now: Date = new Date()): string {
  const clock = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (clock) {
    const [h, m] = [Number(clock[1]), Number(clock[2])];
    if (h > 23 || m > 59) throw new UsageError(`--at ${text}: not a time of day`);
    const at = new Date(now);
    at.setHours(h, m, 0, 0);
    if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
    return at.toISOString();
  }
  const t = Date.parse(text);
  if (Number.isNaN(t)) throw new UsageError(`--at ${text}: use HH:MM or a date and time like 2026-11-23T09:30`);
  return new Date(t).toISOString();
}

const SINCE_UNITS_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** `--since` → an ISO time: an age (`30m`, `24h`, `7d`) back from now, or a date and time (`2026-11-23T09:30`). */
export function parseSince(text: string, now: Date = new Date()): string {
  const age = /^(\d+)([mhd])$/.exec(text.trim());
  if (age) return new Date(now.getTime() - Number(age[1]) * SINCE_UNITS_MS[age[2] as keyof typeof SINCE_UNITS_MS]).toISOString();
  const t = Date.parse(text);
  if (Number.isNaN(t)) throw new UsageError(`--since ${text}: use an age like 30m, 24h, 7d, or a date like 2026-11-23T09:30`);
  return new Date(t).toISOString();
}
