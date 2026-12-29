import { ACTIVE_RUN_STATUSES, Controller, ControlRequest, HookSpec, Pace, RunError, RunStatus, type RunsSummary } from "@baton/shared";
import type { Kysely, Selectable } from "kysely";
import { z } from "zod";
import { Position } from "../../runs/protocol.ts";
import type { DB } from "../tables.ts";
import { readJson, writeJson } from "./json.ts";

/** Who holds a waiting run, with what only the server keeps: the claim id and how long the claim lasts unused. */
/**
 * What's stored of who holds a run. `userId`: the user who made the claim, if it was a user. `linkId`: the takeover
 * link whose session made it. Not sent to anyone.
 */
const claim = { claimId: z.string(), leaseMs: z.int(), userId: z.string().optional(), linkId: z.string().optional() };
export const StoredController = z.strictObject({ ...Controller.shape, ...claim });
export type StoredController = z.infer<typeof StoredController>;
/** A pending request to take control from the script, with the claim id it will become. */
export const StoredControlRequest = z.strictObject({ ...ControlRequest.shape, ...claim });
export type StoredControlRequest = z.infer<typeof StoredControlRequest>;

export type RunRecord = {
  id: string;
  automation: string;
  /** The file as registered when the run was queued. */
  automationPath: string;
  profileId: string;
  profile: string;
  status: RunStatus;
  input: unknown;
  /** Saved after the last finished step. */
  state: unknown;
  /** Where the run goes on from. */
  position: z.infer<typeof Position> | null;
  /** Started and not finished (set when a step starts, cleared at its checkpoint). */
  currentStep: string | null;
  itemIndex: number | null;
  itemsTotal: number | null;
  reason: string | null;
  error: RunError | null;
  result: unknown;
  /** The run's own tab (CDP target id). */
  targetId: string | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  controller: StoredController | null;
  /** Since when a run that needs a takeover has had nobody in control (for the takeover timeout). */
  waitingSince: string | null;
  controlRequest: StoredControlRequest | null;
  /** Hooks given when the run was started, and whether the automation's and global ones are skipped. */
  hooks: RunHooks | null;
  priority: number;
  /** Not started before this time: `--at`, or a rest's wake time. */
  notBefore: string | null;
  /** The automation's sites when the run was queued (for one-per-site). */
  sites: string[];
  /** How fast `ctx.type` and `ctx.pause` go. */
  pace: Pace;
  /** When it would finish, it waits for a takeover instead (on its last page). */
  handoverAtEnd: boolean;
  /** Waiting for a takeover after its last item: resuming finishes it. */
  atEnd: boolean;
  /** Optional idempotency key from `runs.start`; unique while the run exists. */
  requestKey: string | null;
};

export const RunHooks = z.strictObject({ list: z.array(HookSpec), noDefaults: z.boolean() });
export type RunHooks = z.infer<typeof RunHooks>;

const Json = z.unknown();
const opt = <T>(text: string | null, read: (t: string) => T): T | null => (text === null ? null : read(text));
const optJson = (value: unknown) => (value === null || value === undefined ? null : writeJson(value));

const toRecord = (r: Selectable<DB["runs"]>): RunRecord => ({
  id: r.id,
  automation: r.automation,
  automationPath: r.automation_path,
  profileId: r.profile_id,
  profile: r.profile,
  status: RunStatus.parse(r.status),
  input: readJson(Json, r.input, "run input"),
  state: opt(r.state, (t) => readJson(Json, t, "run state")),
  position: opt(r.position, (t) => readJson(Position, t, "run position")),
  currentStep: r.current_step,
  itemIndex: r.item_index,
  itemsTotal: r.items_total,
  reason: r.reason,
  error: opt(r.error, (t) => readJson(RunError, t, "run error")),
  result: opt(r.result, (t) => readJson(Json, t, "run result")),
  targetId: r.target_id,
  createdAt: r.created_at,
  startedAt: r.started_at,
  endedAt: r.ended_at,
  controller: opt(r.controller, (t) => readJson(StoredController, t, "run controller")),
  waitingSince: r.waiting_since,
  controlRequest: opt(r.control_request, (t) => readJson(StoredControlRequest, t, "run control request")),
  hooks: opt(r.hooks, (t) => readJson(RunHooks, t, "run hooks")),
  priority: r.priority,
  notBefore: r.not_before,
  sites: readJson(z.array(z.string()), r.sites, "run sites"),
  pace: Pace.parse(r.pace),
  handoverAtEnd: r.handover_at_end === 1,
  atEnd: r.at_end === 1,
  requestKey: r.request_key,
});

const toRow = (r: RunRecord): Selectable<DB["runs"]> => ({
  id: r.id,
  automation: r.automation,
  automation_path: r.automationPath,
  profile_id: r.profileId,
  profile: r.profile,
  status: r.status,
  input: writeJson(r.input ?? null),
  state: optJson(r.state),
  position: optJson(r.position),
  current_step: r.currentStep,
  item_index: r.itemIndex,
  items_total: r.itemsTotal,
  reason: r.reason,
  error: optJson(r.error),
  result: optJson(r.result),
  target_id: r.targetId,
  created_at: r.createdAt,
  started_at: r.startedAt,
  ended_at: r.endedAt,
  controller: optJson(r.controller),
  waiting_since: r.waitingSince,
  control_request: optJson(r.controlRequest),
  hooks: optJson(r.hooks),
  priority: r.priority,
  not_before: r.notBefore,
  sites: writeJson(r.sites),
  pace: r.pace,
  handover_at_end: r.handoverAtEnd ? 1 : 0,
  at_end: r.atEnd ? 1 : 0,
  request_key: r.requestKey,
});

export type RunFilter = {
  status?: RunStatus | undefined;
  automation?: string | undefined;
  profile?: string | undefined;
  /** Only runs of these profiles. */
  profileIds?: readonly string[] | undefined;
  /** true: only runs under way; false: only the others. */
  active?: boolean | undefined;
  /** Queued at or after this time. */
  since?: string | undefined;
  /** Only runs older than this one (the next page after it). */
  before?: { createdAt: string; id: string } | undefined;
  limit?: number | undefined;
};

export function runsRepo(db: Kysely<DB>) {
  const filtered = ({ status, automation, profile, profileIds, active, since }: Omit<RunFilter, "before" | "limit">) => {
    let q = db.selectFrom("runs");
    if (status) q = q.where("status", "=", status);
    if (automation) q = q.where("automation", "=", automation);
    if (profile) q = q.where("profile", "=", profile);
    if (profileIds) q = q.where("profile_id", "in", profileIds);
    if (active !== undefined) q = q.where("status", active ? "in" : "not in", ACTIVE_RUN_STATUSES);
    if (since) q = q.where("created_at", ">=", since);
    return q;
  };
  return {
    async insert(run: RunRecord): Promise<"inserted" | "duplicate_request_key"> {
      try {
        await db.insertInto("runs").values(toRow(run)).execute();
        return "inserted";
      } catch (e) {
        if (e instanceof Error && e.message.includes("UNIQUE constraint failed: runs.request_key")) {
          return "duplicate_request_key";
        }
        throw e;
      }
    },
    async put(run: RunRecord): Promise<void> {
      const row = toRow(run);
      const { id: _key, ...rest } = row;
      await db
        .insertInto("runs")
        .values(row)
        .onConflict((oc) => oc.column("id").doUpdateSet(rest))
        .execute();
    },
    async get(id: string): Promise<RunRecord | undefined> {
      const row = await db.selectFrom("runs").selectAll().where("id", "=", id).executeTakeFirst();
      return row && toRecord(row);
    },
    async byRequestKey(requestKey: string): Promise<RunRecord | undefined> {
      const row = await db.selectFrom("runs").selectAll().where("request_key", "=", requestKey).executeTakeFirst();
      return row && toRecord(row);
    },
    /** Newest first. */
    async list({ before, limit = 100, ...filter }: RunFilter = {}): Promise<RunRecord[]> {
      let q = filtered(filter);
      if (before) {
        const { createdAt, id } = before;
        q = q.where((eb) => eb.or([eb("created_at", "<", createdAt), eb.and([eb("created_at", "=", createdAt), eb("id", "<", id)])]));
      }
      return (await q.selectAll().orderBy("created_at", "desc").orderBy("id", "desc").limit(limit).execute()).map(toRecord);
    },
    /** How many runs match (pages aside). */
    async count(filter: Omit<RunFilter, "before" | "limit"> = {}): Promise<number> {
      const row = await filtered(filter)
        .select((eb) => eb.fn.countAll<number>().as("n"))
        .executeTakeFirstOrThrow();
      return Number(row.n);
    },
    /** Oldest first: the queue order. */
    async withStatus(statuses: readonly RunStatus[]): Promise<RunRecord[]> {
      if (statuses.length === 0) return [];
      return (await db.selectFrom("runs").selectAll().where("status", "in", statuses).orderBy("created_at").orderBy("id").execute()).map(
        toRecord,
      );
    },
    /** Runs under way, by status, and the earliest time a queued or resting one is due. One query. */
    async summary(): Promise<RunsSummary> {
      const rows = await db
        .selectFrom("runs")
        .select((eb) => [
          "status",
          eb.fn.countAll<number>().as("n"),
          eb.fn.min<string>(eb.fn.coalesce("not_before", "created_at")).as("due"),
        ])
        .where("status", "in", ["queued", "running", "resting", "needs_takeover"])
        .groupBy("status")
        .execute();
      const of = (status: RunStatus) => rows.find((r) => r.status === status);
      const count = (status: RunStatus) => Number(of(status)?.n ?? 0);
      const due = [of("queued")?.due, of("resting")?.due].filter((d): d is string => typeof d === "string").sort();
      return {
        queued: count("queued"),
        running: count("running"),
        resting: count("resting"),
        needsTakeover: count("needs_takeover"),
        nextStartAt: due[0] ?? null,
      };
    },
    async countForAutomation(automation: string, statuses: readonly RunStatus[]): Promise<number> {
      const row = await db
        .selectFrom("runs")
        .select((eb) => eb.fn.countAll<number>().as("n"))
        .where("automation", "=", automation)
        .where("status", "in", statuses)
        .executeTakeFirstOrThrow();
      return Number(row.n);
    },
    /** Ended runs, for clean-up after the retention time. */
    async endedBefore(at: string): Promise<RunRecord[]> {
      return (await db.selectFrom("runs").selectAll().where("ended_at", "is not", null).where("ended_at", "<", at).execute()).map(toRecord);
    },
    async delete(id: string): Promise<void> {
      await db.deleteFrom("runs").where("id", "=", id).execute();
    },
  };
}
