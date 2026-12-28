import { Controller, ControlOutcome, type RunSpan, type RunStats, SpanKind } from "@baton/shared";
import type { Kysely, Selectable } from "kysely";
import { z } from "zod";
import type { DB } from "../tables.ts";
import { readJson, writeJson } from "./json.ts";

const PageCommandsMap = z.record(z.string(), z.int().min(0));

export type RunStatsRow = {
  runId: string;
  stepsFinished: number;
  stepsRetried: number;
  pageCommands: Record<string, number>;
  pageTextChars: number;
  lastSeenAt: string;
};

export type OpenSpanRow = {
  id: number;
  runId: string;
  kind: RunSpan["kind"];
  startedAt: string;
  lastSeenAt: string;
  runStatus: string;
  runEndedAt: string | null;
};

export type WindowRunRow = {
  id: string;
  automation: string;
  status: string;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  recorded: boolean;
};

const toSpan = (r: Selectable<DB["run_spans"]>): RunSpan => ({
  kind: SpanKind.parse(r.kind),
  startedAt: r.started_at,
  endedAt: r.ended_at,
  name: r.controller_name,
  via: r.controller_via === null ? null : Controller.shape.via.parse(r.controller_via),
  outcome: r.outcome === null ? null : ControlOutcome.parse(r.outcome),
});

export function computeTotals(spans: readonly RunSpan[]): RunStats["totals"] {
  const totals = { runningMs: 0, waitingMs: 0, controlledMs: 0, restingMs: 0 };
  for (const s of spans) {
    if (s.endedAt === null) continue;
    const ms = Math.max(0, Date.parse(s.endedAt) - Date.parse(s.startedAt));
    if (s.kind === "running") totals.runningMs += ms;
    else if (s.kind === "waiting") totals.waitingMs += ms;
    else if (s.kind === "controlled") totals.controlledMs += ms;
    else if (s.kind === "resting") totals.restingMs += ms;
  }
  return totals;
}

export function statsRepo(db: Kysely<DB>) {
  return {
    /** Creates the stats row for a newly created run. */
    async create(runId: string, at: string): Promise<void> {
      await db
        .insertInto("run_stats")
        .values({
          run_id: runId,
          steps_finished: 0,
          steps_retried: 0,
          page_commands: "{}",
          page_text_chars: 0,
          last_seen_at: at,
        })
        .onConflict((oc) => oc.column("run_id").doNothing())
        .execute();
    },

    /** Closes any open span of `runId` (setting `outcome` if it was `controlled`), optionally opens a new one, and updates `last_seen_at`. */
    async transition(
      runId: string,
      at: string,
      options: {
        controlledOutcome?: ControlOutcome | undefined;
        open?: { kind: RunSpan["kind"]; name?: string | null; via?: RunSpan["via"] } | null | undefined;
      },
    ): Promise<void> {
      await db.transaction().execute(async (trx) => {
        const updated = await trx.updateTable("run_stats").set({ last_seen_at: at }).where("run_id", "=", runId).executeTakeFirst();
        // Older runs (before migration 0009) have no run_stats row; leave them unrecorded.
        if (Number(updated.numUpdatedRows) === 0) return;

        const open = await trx
          .selectFrom("run_spans")
          .select(["id", "kind", "started_at"])
          .where("run_id", "=", runId)
          .where("ended_at", "is", null)
          .execute();
        for (const s of open) {
          // Never end a span earlier than its start.
          const endedAt = Date.parse(at) < Date.parse(s.started_at) ? s.started_at : at;
          await trx
            .updateTable("run_spans")
            .set({
              ended_at: endedAt,
              ...(s.kind === "controlled" && options.controlledOutcome ? { outcome: options.controlledOutcome } : {}),
            })
            .where("id", "=", s.id)
            .execute();
        }
        if (options.open) {
          await trx
            .insertInto("run_spans")
            .values({
              run_id: runId,
              kind: options.open.kind,
              started_at: at,
              ended_at: null,
              controller_name: options.open.name ?? null,
              controller_via: options.open.via ?? null,
              outcome: null,
            })
            .execute();
        }
      });
    },

    async incrementSteps(runId: string, at: string, delta: { finished?: number; retried?: number }): Promise<void> {
      await db.transaction().execute(async (trx) => {
        const row = await trx
          .selectFrom("run_stats")
          .select(["steps_finished", "steps_retried"])
          .where("run_id", "=", runId)
          .executeTakeFirst();
        if (!row) return;
        await trx
          .updateTable("run_stats")
          .set({
            steps_finished: row.steps_finished + (delta.finished ?? 0),
            steps_retried: row.steps_retried + (delta.retried ?? 0),
            last_seen_at: at,
          })
          .where("run_id", "=", runId)
          .execute();
      });
    },

    async addPageCommands(runId: string, at: string, commands: Record<string, number>, pageTextChars: number): Promise<void> {
      await db.transaction().execute(async (trx) => {
        const row = await trx
          .selectFrom("run_stats")
          .select(["page_commands", "page_text_chars"])
          .where("run_id", "=", runId)
          .executeTakeFirst();
        if (!row) return;
        const current = readJson(PageCommandsMap, row.page_commands, "run page commands");
        for (const [kind, count] of Object.entries(commands)) {
          if (count > 0) current[kind] = (current[kind] ?? 0) + count;
        }
        await trx
          .updateTable("run_stats")
          .set({
            page_commands: writeJson(current),
            page_text_chars: row.page_text_chars + Math.max(0, pageTextChars),
            last_seen_at: at,
          })
          .where("run_id", "=", runId)
          .execute();
      });
    },

    async touch(runId: string, at: string): Promise<void> {
      await db.updateTable("run_stats").set({ last_seen_at: at }).where("run_id", "=", runId).execute();
    },

    /** Closes all open `running` spans at `at` (clean shutdown) and updates their `last_seen_at`. */
    async closeOpenRunningAt(at: string): Promise<void> {
      await db.transaction().execute(async (trx) => {
        const open = await trx
          .selectFrom("run_spans")
          .select(["id", "run_id", "started_at"])
          .where("kind", "=", "running")
          .where("ended_at", "is", null)
          .execute();
        for (const s of open) {
          const endedAt = Date.parse(at) < Date.parse(s.started_at) ? s.started_at : at;
          await trx.updateTable("run_spans").set({ ended_at: endedAt }).where("id", "=", s.id).execute();
          await trx.updateTable("run_stats").set({ last_seen_at: endedAt }).where("run_id", "=", s.run_id).execute();
        }
      });
    },

    /** Lists all currently open spans joined with their run status and last_seen_at, for recovery after a crash. */
    async openSpans(): Promise<OpenSpanRow[]> {
      const rows = await db
        .selectFrom("run_spans")
        .innerJoin("run_stats", "run_stats.run_id", "run_spans.run_id")
        .innerJoin("runs", "runs.id", "run_spans.run_id")
        .select([
          "run_spans.id as id",
          "run_spans.run_id as runId",
          "run_spans.kind as kind",
          "run_spans.started_at as startedAt",
          "run_stats.last_seen_at as lastSeenAt",
          "runs.status as runStatus",
          "runs.ended_at as runEndedAt",
        ])
        .where("run_spans.ended_at", "is", null)
        .execute();
      return rows.map((r) => ({
        ...r,
        kind: SpanKind.parse(r.kind),
      }));
    },

    async closeSpanById(id: number, endedAt: string, outcome?: ControlOutcome): Promise<void> {
      await db
        .updateTable("run_spans")
        .set({ ended_at: endedAt, ...(outcome ? { outcome } : {}) })
        .where("id", "=", id)
        .where("ended_at", "is", null)
        .execute();
    },

    /** Returns full statistics for a single run, or null if the run has no recorded statistics. */
    async get(runId: string): Promise<RunStats | null> {
      const stats = await db.selectFrom("run_stats").selectAll().where("run_id", "=", runId).executeTakeFirst();
      if (!stats) return null;
      const spanRows = await db.selectFrom("run_spans").selectAll().where("run_id", "=", runId).orderBy("id", "asc").execute();
      const spans = spanRows.map(toSpan);
      return {
        spans,
        totals: computeTotals(spans),
        counts: {
          stepsFinished: stats.steps_finished,
          stepsRetried: stats.steps_retried,
          pageCommands: readJson(PageCommandsMap, stats.page_commands, "run page commands"),
          pageTextChars: stats.page_text_chars,
        },
      };
    },

    /** Runs in the window (excluding `manual`), with whether each run has recorded stats. */
    async runsInWindow(sinceIso: string, excludeAutomation: string, automation?: string): Promise<WindowRunRow[]> {
      let q = db
        .selectFrom("runs")
        .leftJoin("run_stats", "run_stats.run_id", "runs.id")
        .select([
          "runs.id as id",
          "runs.automation as automation",
          "runs.status as status",
          "runs.created_at as createdAt",
          "runs.started_at as startedAt",
          "runs.ended_at as endedAt",
          "run_stats.run_id as statsRunId",
        ])
        .where("runs.created_at", ">=", sinceIso)
        .where("runs.automation", "!=", excludeAutomation);
      if (automation) q = q.where("runs.automation", "=", automation);
      const rows = await q.execute();
      return rows.map((r) => ({
        id: r.id,
        automation: r.automation,
        status: r.status,
        createdAt: r.createdAt,
        startedAt: r.startedAt,
        endedAt: r.endedAt,
        recorded: r.statsRunId !== null,
      }));
    },

    /** All spans for the given run IDs, grouped by runId. */
    async spansForRuns(runIds: readonly string[]): Promise<Map<string, RunSpan[]>> {
      const map = new Map<string, RunSpan[]>();
      if (runIds.length === 0) return map;
      // SQLite has a variable limit (~999); chunk safely.
      for (let i = 0; i < runIds.length; i += 500) {
        const chunk = runIds.slice(i, i + 500);
        const rows = await db.selectFrom("run_spans").selectAll().where("run_id", "in", chunk).orderBy("id", "asc").execute();
        for (const r of rows) {
          const list = map.get(r.run_id) ?? [];
          list.push(toSpan(r));
          map.set(r.run_id, list);
        }
      }
      return map;
    },
  };
}
