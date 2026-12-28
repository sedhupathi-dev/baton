import type { RunError } from "@baton/shared";
import { type Masker, maskMessage, withoutCutQuotes } from "../secrets/mask.ts";
import type { FromRunner } from "./protocol.ts";

/**
 * Stored secrets are taken out of what a run process sends before anything is stored or sent on. No I/O here: the
 * masker comes from the caller.
 */

/** Messages `scrubFromRunner` cleans. */
export const SCRUBBED = ["log", "console", "status", "started", "end", "file"] as const;

/**
 * Messages that pass unchanged, and why. Every kind is in one of the two lists (a test checks), so a new one can't
 * be forgotten.
 */
export const NOT_SCRUBBED = [
  "checkpoint", // `state` goes back to the script as it was, or it would break without anybody noticing
  "secret_get", // the name of a secret, never a value
  "tab",
  "solved",
  "described", // while loading an automation, not from a run
  "describe_failed",
  "tool_done", // page commands mask their whole answer, errors included (`runs.page`)
  "tool_failed",
] as const;

/** Files that hold text; pictures stay as they are. */
const TEXT_FILE = /\.(json|txt)$/i;

const maskError = (error: RunError | null, mask: Masker): RunError | null =>
  error && { ...mask(error), message: maskMessage(error.message, mask), stack: error.stack && maskMessage(error.stack, mask) };

/** Line by line inside each text: in the file itself, a text's line breaks are escaped. */
function jsonWithoutCutQuotes(json: string): string {
  try {
    const value: unknown = JSON.parse(json, (_key, v: unknown) => (typeof v === "string" ? withoutCutQuotes(v) : v));
    return `${JSON.stringify(value, null, 2)}\n`;
  } catch {
    return withoutCutQuotes(json);
  }
}

export function scrubFromRunner(m: FromRunner, mask: Masker): FromRunner {
  switch (m.type) {
    // Only free text is masked: a value that happens to read "info" must not break a line's level or time.
    case "log":
      return { ...m, line: { ...m.line, message: maskMessage(m.line.message, mask), step: mask(m.line.step) } };
    case "console":
      return { ...m, entry: { ...m.entry, text: mask(m.entry.text), url: mask(m.entry.url) } };
    case "status":
      return { ...m, text: m.text && maskMessage(m.text, mask) };
    case "started":
      return { ...m, step: mask(m.step) };
    case "end": {
      const e = m.ending;
      switch (e.status) {
        case "done":
          return { ...m, ending: { ...e, result: mask(e.result) } };
        case "needs_takeover":
        case "failed":
          return { ...m, ending: { ...e, reason: maskMessage(e.reason, mask), error: maskError(e.error, mask) } };
        default:
          return m;
      }
    }
    case "file": {
      if (!TEXT_FILE.test(m.name)) return m;
      const text = Buffer.from(m.data).toString("utf8");
      const masked = mask(mask.empty || !m.name.endsWith(".json") ? text : jsonWithoutCutQuotes(text));
      return masked === text ? m : { ...m, data: Buffer.from(masked, "utf8") };
    }
    default:
      return m;
  }
}

/**
 * The values each run was given (`ctx.secret`, `fillSecret`), kept in memory while it has a process or a page
 * session, so one that's changed or deleted meanwhile is still masked.
 */
export function givenValues() {
  const runs = new Map<string, { values: Set<string>; holds: number }>();
  const of = (id: string) => {
    let run = runs.get(id);
    if (!run) {
      run = { values: new Set(), holds: 0 };
      runs.set(id, run);
    }
    return run;
  };
  const kept = new Map<string, () => void>();
  const hold = (id: string): (() => void) => {
    const run = of(id);
    run.holds++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--run.holds === 0) runs.delete(id);
    };
  };
  return {
    add(id: string, value: string): void {
      of(id).values.add(value);
    },
    /** Keeps the values until `drop`: a resumed run's new process still has to cover them in pictures. */
    keep(id: string): void {
      if (!kept.has(id)) kept.set(id, hold(id));
    },
    drop(id: string): void {
      kept.get(id)?.();
      kept.delete(id);
    },
    of: (id: string): string[] => [...(runs.get(id)?.values ?? [])],
    /** Keeps the run's values until the returned function is called; they go with the last one. */
    hold,
  };
}
