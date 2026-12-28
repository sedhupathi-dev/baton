import { z } from "zod";
import { Name } from "../names.ts";
import { HookSpec } from "./hooks.ts";

const Iso = z.iso.datetime();

/**
 * Where a run is. `needs_takeover`: a step failed or handed over; its process ended and its tab is kept for whoever
 * takes control. `parked`: given up for now (nobody came, or someone parked it); tab closed, browser let go, it can
 * be resumed later. `failed`: it couldn't start or go on (bad input, an automation that doesn't load).
 */
export const RunStatus = z.enum(["queued", "running", "resting", "needs_takeover", "parked", "done", "failed", "stopped"]);
export type RunStatus = z.infer<typeof RunStatus>;
/** Runs under way: queued, working, on a break, or waiting for a takeover. */
export const ACTIVE_RUN_STATUSES = ["queued", "running", "resting", "needs_takeover"] as const satisfies readonly RunStatus[];
/** Runs that hold their place on their profile (the runs-per-profile rule counts them). */
export const HOLDING_RUN_STATUSES = ["running", "resting", "needs_takeover"] as const satisfies readonly RunStatus[];
export const isActiveRun = (s: RunStatus) => (ACTIVE_RUN_STATUSES as readonly RunStatus[]).includes(s);
/** Runs that haven't ended: active ones, and parked ones that can still be resumed or stopped. */
export const UNFINISHED_RUN_STATUSES = [...ACTIVE_RUN_STATUSES, "parked"] as const satisfies readonly RunStatus[];
export const isUnfinishedRun = (s: RunStatus) => (UNFINISHED_RUN_STATUSES as readonly RunStatus[]).includes(s);

/** Who holds a waiting run: one person or one agent at a time. Their claim id is only ever shown to them. */
export const Controller = z.strictObject({
  name: z.string(),
  /** `web`: a person in the web UI; `cli`: the CLI (or a hook, an agent) on the baton machine; `remote`: a token. */
  via: z.enum(["web", "cli", "remote"]),
  since: Iso,
  lastActiveAt: Iso,
});
export type Controller = z.infer<typeof Controller>;

/**
 * When control passes from the running script: cut the step off now, after this step, after this item, or at the
 * end (after the last item, with its page and browser kept). At the last boundary, `step` and `item` mean the end too.
 */
export const TakeWhen = z.enum(["now", "step", "item", "end"]);
export type TakeWhen = z.infer<typeof TakeWhen>;
export const ControlRequest = z.strictObject({ name: z.string(), via: Controller.shape.via, when: TakeWhen, since: Iso });
export type ControlRequest = z.infer<typeof ControlRequest>;

export const AutomationStep = z.strictObject({
  name: z.string(),
  describe: z.string().nullable(),
  /** Never run twice for the same item (see `once` in the automation API). */
  once: z.boolean(),
});
export type AutomationStep = z.infer<typeof AutomationStep>;

/**
 * How fast `ctx.type` and `ctx.pause` go: `brisk` for dry runs, `normal` for everyday runs, `careful` for a new
 * profile or the days after a warning. Explicit waits and rests are never scaled.
 */
export const Pace = z.enum(["brisk", "normal", "careful"]);
export type Pace = z.infer<typeof Pace>;

/** A popup or warning screen the automation watches for during every step (see `screens` in the automation API). */
export const AutomationScreen = z.strictObject({
  name: z.string(),
  /** close: baton closes it and the step goes on; handover: the step stops for a takeover. */
  kind: z.enum(["close", "handover"]),
  /** What it does, in words: "presses Escape", or the handover's reason. */
  describe: z.string(),
  /** A handover that baton resumes by itself once its `until` check passes. */
  resumesWhenSolved: z.boolean(),
});
export type AutomationScreen = z.infer<typeof AutomationScreen>;

/** What baton read from an automation file (in a separate process, so the server never loads your code). */
export const AutomationInfo = z.strictObject({
  name: Name,
  describe: z.string().nullable(),
  /** Domains it works on (see `sites` in the automation API); empty: the automation is its own site. */
  sites: z.array(z.string()).default([]),
  start: z.string(),
  steps: z.array(AutomationStep),
  /** Commands for whoever holds a takeover. */
  actions: z.array(z.strictObject({ name: z.string(), describe: z.string().nullable() })).default([]),
  /** Hooks declared in the automation's file. */
  hooks: z.array(HookSpec).default([]),
  screens: z.array(AutomationScreen).default([]),
  /** The pace runs use unless they're started with another. */
  pace: Pace.default("normal"),
  /** Steps are run again after a dropped connection (false: the automation turned it off). */
  networkRetry: z.boolean().default(true),
  /** It runs its steps once per item of its input. */
  items: z.boolean(),
  /** The input as JSON Schema, when it could be converted. */
  inputSchema: z.unknown().nullable(),
});
export type AutomationInfo = z.infer<typeof AutomationInfo>;

export const Automation = z.strictObject({
  name: Name,
  /** Absolute path of the file; each run loads it fresh. */
  path: z.string(),
  addedAt: Iso,
  loadedAt: Iso,
  /** Null when the file didn't load at the last read; `error` says why. */
  info: AutomationInfo.nullable(),
  error: z.string().nullable(),
});
export type Automation = z.infer<typeof Automation>;

export const RunError = z.strictObject({
  message: z.string(),
  step: z.string().nullable(),
  url: z.string().nullable(),
  stack: z.string().nullable(),
});
export type RunError = z.infer<typeof RunError>;

export const Run = z.strictObject({
  id: z.string(),
  automation: Name,
  profile: Name,
  status: RunStatus,
  createdAt: Iso,
  startedAt: Iso.nullable(),
  endedAt: Iso.nullable(),
  /** The step running now, or where it stopped. */
  step: z.string().nullable(),
  item: z.strictObject({ index: z.int(), total: z.int() }).nullable(),
  /** Why it needs a takeover, failed or was stopped. */
  reason: z.string().nullable(),
  error: RunError.nullable(),
  /** Higher runs first; at equal priority, runs that already started, then the oldest. */
  priority: z.int(),
  /** Not started before this time (`--at`), or a rest's wake time. */
  notBefore: Iso.nullable(),
  /**
   * What a run is waiting for, in words: why a queued run hasn't started ("no free browser"…), or what a running
   * one waits on ("offline since 10:42 · try 2 of 3 at 10:44"); null when it isn't waiting.
   */
  waitingFor: z.string().nullable(),
  pace: Pace,
  /** Who has taken control of it (needs takeover only); null while it waits for someone. */
  controller: Controller.nullable(),
  /** Someone waiting to take control from the running script (one at a time). */
  controlRequest: ControlRequest.nullable(),
  /** Started with `handoverAtEnd`: when it would finish, it waits for a takeover instead, on its last page. */
  handoverAtEnd: z.boolean(),
  /**
   * Waiting for a takeover after its last item (`handoverAtEnd`, or someone asked for control at the end): nothing
   * went wrong. Resuming finishes it (done, with its result); `item` runs an item again.
   */
  atEnd: z.boolean(),
  /** True when sensitive fields (`input`, `state`, `error`) were omitted for an agent token. */
  redacted: z.boolean().optional(),
});
export type Run = z.infer<typeof Run>;

export const RunFile = z.strictObject({ name: z.string(), size: z.int() });
export type RunFile = z.infer<typeof RunFile>;

/** One page of runs (newest first): `next` is the `before` that gives the page after it, null on the last page. */
export const RunsPage = z.strictObject({ runs: z.array(Run), next: z.string().nullable(), total: z.int() });
export type RunsPage = z.infer<typeof RunsPage>;

export const SpanKind = z.enum(["running", "waiting", "controlled", "resting"]);
export type SpanKind = z.infer<typeof SpanKind>;

export const ControlOutcome = z.enum(["resumed", "released", "expired", "taken", "parked", "stopped"]);
export type ControlOutcome = z.infer<typeof ControlOutcome>;

export const RunSpan = z.strictObject({
  kind: SpanKind,
  startedAt: Iso,
  endedAt: Iso.nullable(),
  /** Controller name when `kind === "controlled"`, null otherwise. */
  name: z.string().nullable(),
  /** Controller transport when `kind === "controlled"`, null otherwise. */
  via: Controller.shape.via.nullable(),
  /** How a `controlled` span ended; null while open, for other span kinds, or if the run failed while controlled. */
  outcome: ControlOutcome.nullable(),
});
export type RunSpan = z.infer<typeof RunSpan>;

export const RunStatsTotals = z.strictObject({
  runningMs: z.int().min(0),
  waitingMs: z.int().min(0),
  controlledMs: z.int().min(0),
  restingMs: z.int().min(0),
});
export type RunStatsTotals = z.infer<typeof RunStatsTotals>;

export const RunStatsCounts = z.strictObject({
  stepsFinished: z.int().min(0),
  stepsRetried: z.int().min(0),
  pageCommands: z.record(z.string(), z.int().min(0)),
  pageTextChars: z.int().min(0),
});
export type RunStatsCounts = z.infer<typeof RunStatsCounts>;

export const RunStats = z.strictObject({
  spans: z.array(RunSpan),
  /** Sum of closed spans by kind, in milliseconds. */
  totals: RunStatsTotals,
  counts: RunStatsCounts,
});
export type RunStats = z.infer<typeof RunStats>;

export const AutomationStats = z.strictObject({
  automation: Name,
  /**
   * The instant from which this summary really counts: the latest of the requested window's start, the retention
   * limit, and (when the window also holds older runs without statistics) the first recorded run.
   */
  since: Iso,
  /** True when `since` is later than the requested window's start. */
  limited: z.boolean(),
  /** Runs in the window that have recorded statistics. */
  recorded: z.int().min(0),
  /** Older runs in the window that have no recorded statistics. */
  unrecorded: z.int().min(0),
  /** Recorded runs in the window with status `done`. */
  finished: z.int().min(0),
  /** Finished runs with no `controlled` span. */
  withoutHelp: z.int().min(0),
  /** Recorded runs taken over at least once via `web`. */
  byPerson: z.int().min(0),
  /** Recorded runs taken over at least once via `cli` or `remote`. */
  byAgent: z.int().min(0),
  /** Recorded runs in the window with status `parked`. */
  parked: z.int().min(0),
  /** Recorded runs in the window with status `failed`. */
  failed: z.int().min(0),
  /** Median duration (first start to end, waiting included) of finished runs in milliseconds; null when none finished. */
  medianDurationMs: z.int().min(0).nullable(),
  /** Total time spent waiting for a takeover across recorded runs in the window, in milliseconds. */
  waitingMs: z.int().min(0),
});
export type AutomationStats = z.infer<typeof AutomationStats>;

export const AutomationsStats = z.strictObject({
  days: z.int().min(1).max(90),
  windowStart: Iso,
  retentionDays: z.int().min(1),
  automations: z.array(AutomationStats),
});
export type AutomationsStats = z.infer<typeof AutomationsStats>;

export const RunDetail = z.strictObject({
  ...Run.shape,
  input: z.unknown(),
  /** The state saved after the last finished step. */
  state: z.unknown().nullable(),
  /** What the automation's `result` returned, once done. */
  result: z.unknown().nullable(),
  /** A step that started and never finished (it failed, or the run was cut off inside it); null while running. */
  unfinishedStep: z.string().nullable(),
  /**
   * A waiting run baton resumes by itself once its `until` check passes. `watching`: checking now; `paused`: an
   * agent holds it (it resumes the run itself) or the person in control chose to keep it; `solved`: the check
   * passed and the run resumes at `resumesAt` unless the person in control keeps it. Null: no such check.
   */
  solveCheck: z.strictObject({ state: z.enum(["watching", "paused", "solved"]), resumesAt: Iso.nullable() }).nullable(),
  files: z.array(RunFile),
  /** Time, control and activity statistics; null for older runs recorded before statistics were added. */
  stats: RunStats.nullable(),
});
export type RunDetail = z.infer<typeof RunDetail>;

export const LogLevel = z.enum(["info", "warn", "error"]);
export type LogLevel = z.infer<typeof LogLevel>;
export const LogLine = z.strictObject({
  at: Iso,
  level: LogLevel,
  step: z.string().nullable(),
  item: z.int().nullable(),
  message: z.string(),
});
export type LogLine = z.infer<typeof LogLine>;

/** Run folder names a step may create with `screenshot(name)`. */
export const FileStem = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/, "use letters, digits, dots, dashes and underscores");

/** Where a run's file is served (screenshots, the aria snapshot, failure.json, logs). */
export const runFileUrl = (runId: string, name: string) => `/api/runs/${encodeURIComponent(runId)}/files/${encodeURIComponent(name)}`;

/** The host a site entry stands for: `https://app.example.com/x` and `app.example.com` are the same site. */
export function siteHost(site: string): string {
  const text = site.trim().toLowerCase();
  try {
    return new URL(text.includes("://") ? text : `https://${text}`).hostname;
  } catch {
    return text;
  }
}
