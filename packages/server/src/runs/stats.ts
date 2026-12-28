import { type AutomationStats, type AutomationsStats, type ControlOutcome, effectiveGlobal, type RunStats } from "@baton/shared";
import { type Clock, iso } from "../clock.ts";
import type { Repos } from "../store/repos/index.ts";
import type { Via } from "./control.ts";
import { MANUAL_NAME } from "./runner/manual.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

export type StatsDeps = {
  repos: Pick<Repos, "stats" | "automations" | "settings">;
  clock: Clock;
  onError: (context: string, error: unknown) => void;
};

/**
 * Small interface called by `runs/service.ts` whenever a run's status, control, step or page activity changes.
 * Every recording method catches its own errors and logs them, so recording can never fail or block a run.
 */
export type RunStatsRecorder = {
  onCreated(runId: string, at: string): Promise<void>;
  onRunning(runId: string, at: string, controlledOutcome?: ControlOutcome): Promise<void>;
  onStepFinished(runId: string, at: string): Promise<void>;
  onStepRetried(runId: string, at: string): Promise<void>;
  onNeedsTakeover(runId: string, at: string, controller: { name: string; via: Via } | null): Promise<void>;
  onClaimed(runId: string, at: string, controller: { name: string; via: Via }): Promise<void>;
  onReleased(runId: string, at: string, outcome: "released" | "expired"): Promise<void>;
  onResting(runId: string, at: string): Promise<void>;
  onWoke(runId: string, at: string): Promise<void>;
  onParked(runId: string, at: string): Promise<void>;
  onResumedQueued(runId: string, at: string): Promise<void>;
  onEnded(runId: string, at: string, controlledOutcome?: ControlOutcome): Promise<void>;
  onPageCommand(runId: string, at: string, commands: Record<string, number>, pageTextChars: number): Promise<void>;
  onActivity(runId: string, at: string): Promise<void>;
  onCleanStop(at: string): Promise<void>;
  onRecover(): Promise<void>;
};

export type StatsService = RunStatsRecorder & {
  getRunStats(runId: string): Promise<RunStats | null>;
  automations(query?: { days?: number | undefined; automation?: string | undefined }): Promise<AutomationsStats>;
};

export function medianMs(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? null;
  const a = sorted[mid - 1] ?? 0;
  const b = sorted[mid] ?? 0;
  return Math.round((a + b) / 2);
}

/**
 * Records run spans and activity counts, recovers open spans after a hard stop, and computes per-automation
 * summaries over a 1–90 day window.
 */
export function statsService(deps: StatsDeps): StatsService {
  const { repos, clock } = deps;

  async function safe(what: string, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (e) {
      deps.onError(`recording run statistics (${what})`, e);
    }
  }

  return {
    onCreated: (runId, at) => safe("create", () => repos.stats.create(runId, at)),

    onRunning: (runId, at, controlledOutcome) =>
      safe("running", () => repos.stats.transition(runId, at, { controlledOutcome, open: { kind: "running" } })),

    onStepFinished: (runId, at) => safe("step finished", () => repos.stats.incrementSteps(runId, at, { finished: 1 })),

    onStepRetried: (runId, at) => safe("step retried", () => repos.stats.incrementSteps(runId, at, { retried: 1 })),

    onNeedsTakeover: (runId, at, controller) =>
      safe("needs takeover", () =>
        repos.stats.transition(runId, at, {
          open: controller ? { kind: "controlled", name: controller.name, via: controller.via } : { kind: "waiting" },
        }),
      ),

    onClaimed: (runId, at, controller) =>
      safe("claimed", () =>
        repos.stats.transition(runId, at, {
          controlledOutcome: "taken",
          open: { kind: "controlled", name: controller.name, via: controller.via },
        }),
      ),

    onReleased: (runId, at, outcome) =>
      safe("released", () =>
        repos.stats.transition(runId, at, {
          controlledOutcome: outcome,
          open: { kind: "waiting" },
        }),
      ),

    onResting: (runId, at) => safe("resting", () => repos.stats.transition(runId, at, { open: { kind: "resting" } })),

    onWoke: (runId, at) => safe("woke", () => repos.stats.transition(runId, at, { open: null })),

    onParked: (runId, at) => safe("parked", () => repos.stats.transition(runId, at, { controlledOutcome: "parked", open: null })),

    onResumedQueued: (runId, at) =>
      safe("resumed queued", () => repos.stats.transition(runId, at, { controlledOutcome: "resumed", open: null })),

    onEnded: (runId, at, controlledOutcome) => safe("ended", () => repos.stats.transition(runId, at, { controlledOutcome, open: null })),

    onPageCommand: (runId, at, commands, pageTextChars) =>
      safe("page command", () => repos.stats.addPageCommands(runId, at, commands, pageTextChars)),

    onActivity: (runId, at) => safe("activity", () => repos.stats.touch(runId, at)),

    onCleanStop: (at) => safe("clean stop", () => repos.stats.closeOpenRunningAt(at)),

    /**
     * After a hard stop (or restart), close any open `running` spans — and any open spans belonging to runs that
     * are already ended/parked/queued — at the run's last known time, never at the new server's start time.
     * Runs still in `needs_takeover` or `resting` keep their open span across a restart.
     */
    onRecover: () =>
      safe("recover", async () => {
        for (const span of await repos.stats.openSpans()) {
          const keepOpen =
            (span.runStatus === "needs_takeover" && (span.kind === "waiting" || span.kind === "controlled")) ||
            (span.runStatus === "resting" && span.kind === "resting");
          if (keepOpen) continue;
          const rawEnd = span.runEndedAt ?? span.lastSeenAt;
          const endedAt = Date.parse(rawEnd) < Date.parse(span.startedAt) ? span.startedAt : rawEnd;
          const outcome: ControlOutcome | undefined =
            span.kind === "controlled"
              ? span.runStatus === "parked"
                ? "parked"
                : span.runStatus === "stopped"
                  ? "stopped"
                  : span.runStatus === "done"
                    ? "resumed"
                    : "stopped"
              : undefined;
          await repos.stats.closeSpanById(span.id, endedAt, outcome);
        }
      }),

    async getRunStats(runId: string): Promise<RunStats | null> {
      try {
        return await repos.stats.get(runId);
      } catch (e) {
        deps.onError(`reading run statistics for ${runId}`, e);
        return null;
      }
    },

    async automations(query = {}): Promise<AutomationsStats> {
      const days = query.days ?? 30;
      const now = clock.now();
      const nowMs = now.getTime();
      const { retentionDays } = effectiveGlobal(await repos.settings.getGlobal());
      const windowStartMs = nowMs - days * DAY_MS;
      const retentionStartMs = nowMs - retentionDays * DAY_MS;
      const baseSinceMs = Math.max(windowStartMs, retentionStartMs);
      const baseSinceIso = iso(new Date(baseSinceMs));

      const [runs, registered] = await Promise.all([
        repos.stats.runsInWindow(baseSinceIso, MANUAL_NAME, query.automation),
        repos.automations.list(),
      ]);

      const recordedIds = runs.filter((r) => r.recorded).map((r) => r.id);
      const spansByRun = await repos.stats.spansForRuns(recordedIds);

      const names = new Set<string>();
      for (const a of registered) {
        if (a.name === MANUAL_NAME) continue;
        if (!query.automation || a.name === query.automation) names.add(a.name);
      }
      for (const r of runs) names.add(r.automation);

      const byAutomation = new Map<string, typeof runs>();
      for (const r of runs) {
        const list = byAutomation.get(r.automation) ?? [];
        list.push(r);
        byAutomation.set(r.automation, list);
      }

      const automations: AutomationStats[] = [];
      for (const name of [...names].sort()) {
        const list = byAutomation.get(name) ?? [];
        const recordedRuns = list.filter((r) => r.recorded);
        const unrecorded = list.length - recordedRuns.length;

        let sinceMs = baseSinceMs;
        if (unrecorded > 0 && recordedRuns.length > 0) {
          const firstRecordedMs = Math.min(...recordedRuns.map((r) => Date.parse(r.createdAt)));
          if (Number.isFinite(firstRecordedMs)) sinceMs = Math.max(baseSinceMs, firstRecordedMs);
        }

        let finished = 0;
        let withoutHelp = 0;
        let byPerson = 0;
        let byAgent = 0;
        let parked = 0;
        let failed = 0;
        let waitingMs = 0;
        const durations: number[] = [];

        for (const r of recordedRuns) {
          const spans = spansByRun.get(r.id) ?? [];
          let hasControlled = false;
          let hasPerson = false;
          let hasAgent = false;
          for (const s of spans) {
            if (s.kind === "controlled") {
              hasControlled = true;
              if (s.via === "web") hasPerson = true;
              else if (s.via === "cli" || s.via === "remote") hasAgent = true;
            } else if (s.kind === "waiting") {
              const endMs = s.endedAt ? Date.parse(s.endedAt) : nowMs;
              waitingMs += Math.max(0, endMs - Date.parse(s.startedAt));
            }
          }
          if (hasPerson) byPerson++;
          if (hasAgent) byAgent++;
          if (r.status === "parked") parked++;
          if (r.status === "failed") failed++;
          if (r.status === "done") {
            finished++;
            if (!hasControlled) withoutHelp++;
            if (r.startedAt && r.endedAt) durations.push(Math.max(0, Date.parse(r.endedAt) - Date.parse(r.startedAt)));
          }
        }

        automations.push({
          automation: name,
          since: iso(new Date(sinceMs)),
          limited: sinceMs > windowStartMs,
          recorded: recordedRuns.length,
          unrecorded,
          finished,
          withoutHelp,
          byPerson,
          byAgent,
          parked,
          failed,
          medianDurationMs: medianMs(durations),
          waitingMs,
        });
      }

      return {
        days,
        windowStart: iso(new Date(windowStartMs)),
        retentionDays,
        automations,
      };
    },
  };
}
