import type { AutomationInfo, ControlOutcome } from "@baton/shared";
import {
  ApiError,
  effectiveGlobal,
  HOLDING_RUN_STATUSES,
  type HookSpec,
  isUnfinishedRun,
  type LogLine,
  type Pace,
  type PageCommand,
  type PageResult,
  type Run,
  type RunDetail,
  type RunStatus,
  type RunsPage,
  type ScopedSettings,
  type TakeWhen,
} from "@baton/shared";
import { asActor, SCRIPT, SYSTEM } from "../audit/actor.ts";
import type { AuditEntry, AuditLog } from "../audit/log.ts";
import { auditedCommand, shortenedCommand } from "../audit/page.ts";
import type { BrowserManager } from "../browser/manager.ts";
import { type Clock, iso } from "../clock.ts";
import type { HomePaths } from "../config/home.ts";
import type { EventBus, EventType } from "../events/bus.ts";
import type { TabOwner } from "../live/control.ts";
import { keyedLock } from "../lock.ts";
import { type Masker, MIN_MASKABLE_SECRET_LENGTH, maskMessage, maskSecrets, secretMasker } from "../secrets/mask.ts";
import {
  HIDDEN,
  hideSealed,
  type InputPath,
  openedValues,
  openInput,
  sealedPaths,
  sealInput,
  sensitivePaths,
  usesReservedKey,
} from "../secrets/sealed-input.ts";
import type { SecretsService } from "../secrets/service.ts";
import type { Repos, RunFilter, RunRecord, StoredController, StoredControlRequest } from "../store/repos/index.ts";
import { resolveAgentPageCommand } from "./agent-upload.ts";
import { activeController, checkClaim, checkControl, isExpired, leaseFor, resumePosition, type Via } from "./control.ts";
import { runFolder } from "./files.ts";
import { newRunId } from "./ids.ts";
import { pageTools } from "./page-tools.ts";
import type { RunProcess, RunProcessLauncher } from "./processes.ts";
import type { FromRunner, RunEnding } from "./protocol.ts";
import { describeAutomation } from "./runner/describe.ts";
import { MANUAL_NAME, MANUAL_PATH, manualAutomation } from "./runner/manual.ts";
import { lockSitesOf, type ProfileRule, plan } from "./scheduler.ts";
import { givenValues, scrubFromRunner } from "./scrub.ts";
import type { StatsService } from "./stats.ts";

export type RunsDeps = {
  repos: Pick<Repos, "runs" | "automations" | "profiles" | "settings">;
  stats: Pick<
    StatsService,
    | "onCreated"
    | "onRunning"
    | "onStepFinished"
    | "onStepRetried"
    | "onNeedsTakeover"
    | "onClaimed"
    | "onReleased"
    | "onResting"
    | "onWoke"
    | "onParked"
    | "onResumedQueued"
    | "onEnded"
    | "onPageCommand"
    | "onActivity"
    | "onRecover"
    | "getRunStats"
  >;
  browsers: Pick<BrowserManager, "holdForRun" | "release" | "portOf" | "isProxied" | "list" | "close">;
  processes: RunProcessLauncher;
  events: EventBus;
  audit: AuditLog;
  secrets: Pick<
    SecretsService,
    "resolve" | "allValuesForProfile" | "hasForProfile" | "fillableForProfile" | "maskerForProfile" | "keyForRead" | "keyForWrite"
  >;
  clock: Clock;
  paths: Pick<HomePaths, "home" | "runDir" | "downloadDir">;
  newId: () => string;
  /**
   * Sets a browser's download folder from baton's own connection (see `downloadFolders`): after a run's or a page
   * command's connection may have taken it over.
   */
  claimDownloads: (port: number, dir: string) => Promise<void>;
  /** Closes one tab of a browser (a run's, after a takeover is stopped). */
  closeTab: (port: number, targetId: string) => Promise<void>;
  onError: (context: string, error: unknown) => void;
  /** How long a stopped run's process gets to end by itself before it's killed. */
  stopGraceMs?: number;
  /** A profile's settings as they apply (its own, its group's, global): runs per profile, priority, timeout. */
  profileSettings: (profileId: string) => Promise<ScopedSettings | null>;
  /** Makes a claim id (secret enough that nobody guesses another's). */
  newClaimId: () => string;
  /** After a run's `until` check passes while a person holds it: how long they have to keep control (default 5 s). */
  solvedGraceMs?: number;
  /** Overrides for the kept page-tool process timers (used by tests). */
  pageTimeoutMs?: number;
  pageIdleMs?: number;
  pageCloseGraceMs?: number;
};

/**
 * A run whose process is alive. Its messages are handled one at a time, in order. After a takeover `end` with an
 * `until` check, the process stays (`watching`) to check it while the run waits.
 */
type Live = {
  process: RunProcess;
  stopping: boolean;
  ended: boolean;
  watching: boolean;
  /** What the running run waits on, from the process ("offline since …"). */
  activity: string | null;
  /** The check passed while a person held the run: baton resumes it at `resumesAt` unless they keep control. */
  solved: { resumesAt: Date; timer: NodeJS.Timeout } | null;
  /** The person in control chose to keep it: no checking until they release it. */
  kept: boolean;
};

/** Runs per page of `runs.list` when no limit is given. */
const DEFAULT_RUNS_PAGE = 100;

const ENDED_EVENT: Record<RunEnding["status"], EventType> = {
  done: "run.done",
  needs_takeover: "run.needs_takeover",
  failed: "run.failed",
  stopped: "run.stopped",
  resting: "run.resting",
};

/**
 * Runs: the queue, one process per running run, what the processes report, stopping, and recovery after a
 * restart. One run per profile at a time; a run only takes a new browser below the limit; oldest first.
 */
export function runsService(deps: RunsDeps) {
  const { repos, browsers, events, clock, audit } = deps;
  const live = new Map<string, Live>();
  const stopGraceMs = deps.stopGraceMs ?? 10_000;
  const solvedGraceMs = deps.solvedGraceMs ?? 5_000;
  const folder = (id: string) => runFolder(deps.paths.runDir(id));
  /** Takes the browser's download folder back for baton's connection, so another connection closing can't reset it. */
  async function claimDownloads(run: Pick<RunRecord, "profileId" | "profile">): Promise<void> {
    const port = await browsers.portOf(run.profileId);
    if (port === null) return;
    await deps
      .claimDownloads(port, deps.paths.downloadDir(run.profileId))
      .catch((e: unknown) => deps.onError(`setting the download folder of ${run.profile}`, e));
  }
  const given = givenValues();
  // The values of each unfinished run's sealed input, opened once. An ended run's are opened, used and forgotten.
  const opened = new Map<string, string[]>();
  /** Runs `open` on a run's sealed input with the key; a failure says what's wrong with the key. */
  async function withKey<T>(open: (key: Buffer) => T): Promise<T> {
    const key = await deps.secrets.keyForRead();
    try {
      return open(key);
    } catch (e) {
      throw new ApiError("internal", (e as Error).message);
    }
  }
  /** The input as the script gets it. Throws when it can't be decrypted. */
  async function inputOf(run: Pick<RunRecord, "id" | "input">): Promise<unknown> {
    if (sealedPaths(run.input).length === 0) return run.input;
    return withKey((key) => openInput(run.input, key, run.id));
  }
  /** What the run's sealed input holds, to be masked. Throws when it can't be decrypted. */
  async function sensitiveOf(run: Pick<RunRecord, "id" | "input">): Promise<string[]> {
    const known = opened.get(run.id);
    if (known) return known;
    if (sealedPaths(run.input).length === 0) return [];
    const values = await withKey((key) => openedValues(run.input, key, run.id));
    // Asked of the store: whoever called may hold a record from before the run ended.
    const current = await repos.runs.get(run.id);
    if (current && isUnfinishedRun(current.status)) opened.set(run.id, values);
    return values;
  }

  /**
   * Masks everything this run could have put out. If stored secrets can't be read, only those it was given (nothing
   * else came from the store): a run doesn't fail over its log. If its sensitive input can't be opened, nobody
   * knows what to look for, so every text is hidden.
   */
  async function maskerFor(run: Pick<RunRecord, "id" | "profile" | "input">): Promise<Masker> {
    let sensitive: string[];
    try {
      sensitive = await sensitiveOf(run);
    } catch {
      return hideEverything;
    }
    const known = [...given.of(run.id), ...sensitive];
    try {
      return await deps.secrets.maskerForProfile(run.profile, known);
    } catch {
      return secretMasker(known);
    }
  }

  async function resolveScriptSecret(
    run: Pick<RunRecord, "id" | "profile">,
    name: string,
    by: string,
  ): Promise<{ ok: true; value: string } | { ok: false; error: string }> {
    try {
      const resolved = await deps.secrets.resolve(name, run.profile);
      if (!resolved) {
        return { ok: false, error: `secret "${name}" was not found for profile ${run.profile}` };
      }
      // Without the entry the script doesn't get the value.
      await audit.record({
        action: "secret.use",
        target: resolved.name,
        data: { scope: resolved.scope, run: run.id },
      });
      given.add(run.id, resolved.value);
      given.keep(run.id);
      await events.emit("secret.used", resolved.name, {
        scope: resolved.scope,
        ...(resolved.scopeName !== null ? { [resolved.scope]: resolved.scopeName } : {}),
        run: run.id,
        by,
      });
      return { ok: true, value: resolved.value };
    } catch (e) {
      return { ok: false, error: `secret "${name}": ${e instanceof Error ? e.message : String(e)}` };
    }
  }

  /** A run's file for an agent token or an operator: only of a run they hold. */
  async function checkHeld(id: string, claimId: string | undefined): Promise<void> {
    const run = await requireRun(id);
    if (!claimId || !run.controller) throw new ApiError("forbidden", "Operators and agent tokens only get files of a run they control.");
    checkControl(run, claimId, clock.now());
  }

  const pages = pageTools({
    processes: deps.processes,
    paths: deps.paths,
    clock,
    claimDownloads,
    getSecret: resolveScriptSecret,
    holdSecrets: given.hold,
    openInput: inputOf,
    scrub: async (run, m) => scrubFromRunner(m, await maskerFor(run)),
    timeoutMs: deps.pageTimeoutMs,
    idleMs: deps.pageIdleMs,
    closeGraceMs: deps.pageCloseGraceMs,
  });

  async function requireRun(id: string): Promise<RunRecord> {
    const run = await repos.runs.get(id);
    if (!run) throw new ApiError("not_found", `no run ${id}`);
    return run;
  }

  const toRun = (r: RunRecord): Run => ({
    id: r.id,
    automation: r.automation,
    profile: r.profile,
    status: r.status,
    createdAt: r.createdAt,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
    // Held at the end, or done: past the last step.
    step: r.currentStep ?? (r.status === "done" || (r.status === "needs_takeover" && r.atEnd) ? null : (r.position?.step ?? null)),
    item: r.itemsTotal === null ? null : { index: Math.min(r.itemIndex ?? 0, r.itemsTotal), total: r.itemsTotal },
    reason: r.reason,
    error: r.error,
    priority: r.priority,
    notBefore: r.notBefore,
    waitingFor: r.status === "queued" ? (waitingFor.get(r.id) ?? null) : r.status === "running" ? (live.get(r.id)?.activity ?? null) : null,
    pace: r.pace,
    controller: r.controller && !isExpired(r.controller, clock.now()) ? publicController(r.controller) : null,
    controlRequest: r.controlRequest && { ...publicRequest(r.controlRequest), when: r.controlRequest.when, since: r.controlRequest.since },
    handoverAtEnd: r.handoverAtEnd,
    atEnd: r.status === "needs_takeover" && r.atEnd,
  });

  const publicController = ({ name, via, since, lastActiveAt }: StoredController) => ({ name, via, since, lastActiveAt });
  const publicRequest = ({ name, via }: StoredControlRequest) => ({ name, via });

  async function detail(r: RunRecord): Promise<RunDetail> {
    return {
      ...toRun(r),
      input: hideSealed(r.input),
      // Stored as the script left it; only what's shown is masked.
      state: (await maskerFor(r))(r.state),
      result: r.result,
      unfinishedStep: r.status === "running" ? null : r.currentStep,
      solveCheck: solveCheckOf(r),
      files: await folder(r.id).files(),
      stats: await deps.stats.getRunStats(r.id),
    };
  }

  // ---- runs that resume by themselves once their `until` check passes ----

  /** The run's process for checking `until`, while the run waits. */
  const watcherOf = (r: RunRecord): Live | null => {
    const e = live.get(r.id);
    return r.status === "needs_takeover" && e?.watching ? e : null;
  };
  const activeHolder = (r: RunRecord) => (r.controller && !isExpired(r.controller, clock.now()) ? r.controller : null);
  /** Checked while nobody holds the run or a person does in the web UI; not while an agent does (it resumes itself). */
  const checksNow = (r: RunRecord, e: Live) => {
    const holder = activeHolder(r);
    return !e.kept && (holder === null || holder.via === "web");
  };
  function solveCheckOf(r: RunRecord): RunDetail["solveCheck"] {
    const e = watcherOf(r);
    if (!e) return null;
    if (e.solved) return { state: "solved", resumesAt: e.solved.resumesAt.toISOString() };
    return { state: checksNow(r, e) ? "watching" : "paused", resumesAt: null };
  }
  /** Tells the run's process whether to check now (after a claim, a release, keep). */
  async function syncWatch(id: string): Promise<void> {
    const run = await repos.runs.get(id);
    const e = run && watcherOf(run);
    if (run && e) e.process.send({ type: "watch", on: checksNow(run, e) });
  }
  /** The run stops waiting (resumed, parked, stopped): its checking process ends. */
  function endWatcher(id: string): void {
    const e = live.get(id);
    if (!e?.watching) return;
    if (e.solved) clearTimeout(e.solved.timer);
    live.delete(id);
    e.process.send({ type: "stop" });
    setTimeout(() => e.process.kill(), stopGraceMs).unref();
  }
  async function onSolved(id: string, e: Live): Promise<void> {
    const run = await repos.runs.get(id);
    if (!run || watcherOf(run) !== e || e.solved) return;
    const holder = activeHolder(run);
    if (holder === null) return resumeSolved(id);
    if (holder.via !== "web") return;
    const resumesAt = new Date(clock.now().getTime() + solvedGraceMs);
    const timer = setTimeout(() => {
      void resumeSolved(id).catch((err: unknown) => deps.onError(`resuming run ${id} after its check passed`, err));
    }, solvedGraceMs);
    timer.unref();
    e.solved = { resumesAt, timer };
    await note(id, "info", `solved: resuming in ${Math.round(solvedGraceMs / 1000)} s unless ${holder.name} keeps control`);
  }
  /** Baton's own doing, whoever's message led here (the check's comes with the script's process). */
  function resumeSolved(id: string): Promise<void> {
    return asActor(SYSTEM, () => resumeIfSolved(id));
  }
  function resumeIfSolved(id: string): Promise<void> {
    return exclusive(id, async () => {
      const run = await repos.runs.get(id);
      const e = run && watcherOf(run);
      if (!run || !e || !checksNow(run, e)) return; // resumed, kept or claimed by an agent meanwhile
      await note(id, "info", `solved (${run.reason ?? "takeover"}): resuming`);
      try {
        await resumeWaiting(run, {}, "baton");
      } catch (e) {
        await cantResume(id, (e as Error).message);
      }
    });
  }
  /** Solved, but the run can't go on: it says why and calls for someone, who then resumes it. */
  async function cantResume(id: string, why: string): Promise<void> {
    const run = await repos.runs.get(id);
    if (run?.status !== "needs_takeover") return;
    const e = watcherOf(run);
    if (e) {
      // Not checked again until someone had it: the check would pass, and resuming fail, over and over.
      if (e.solved) clearTimeout(e.solved.timer);
      e.solved = null;
      e.kept = true;
      await syncWatch(id);
    }
    const reason = `solved, but baton couldn't resume it: ${why}`;
    await update(id, (r) => ({ ...r, reason }));
    await note(id, "error", reason);
    await events.emit("run.needs_takeover", id, { automation: run.automation, profile: run.profile, reason, again: true });
  }
  const keep = (id: string, claimId: string): Promise<RunDetail> => exclusive(id, () => keepNow(id, claimId));
  async function keepNow(id: string, claimId: string): Promise<RunDetail> {
    const run = await requireRun(id);
    checkControl(run, claimId, clock.now());
    const e = watcherOf(run);
    if (!e) throw new ApiError("conflict", `run ${id} doesn't resume by itself; nothing to keep`);
    await audit.record({ action: "run.keep", target: id, data: { profile: run.profile } });
    if (e.solved) clearTimeout(e.solved.timer);
    e.solved = null;
    e.kept = true;
    await syncWatch(id);
    await note(id, "info", `${run.controller?.name ?? "the person in control"} kept control; baton checks again once it's released`);
    return detail(run);
  }

  const updating = keyedLock();
  /**
   * Changes a run's record; no other change gets in between reading and writing it. With audit entries, both are one
   * transaction.
   */
  const update = (id: string, change: (r: RunRecord) => RunRecord, ...entries: AuditEntry[]): Promise<RunRecord | undefined> =>
    updating(id, async () => {
      const write = async (runs: Repos["runs"]) => {
        const current = await runs.get(id);
        if (!current) return undefined;
        const next = change(current);
        await runs.put(next);
        return next;
      };
      if (entries.length === 0) return write(repos.runs);
      return audit.change(async (tx, record) => {
        const next = await write(tx.runs);
        if (next) await record(...entries);
        return next;
      }, entries);
    });

  /**
   * What people, agents and baton do with a run (claim, release, resume, park, stop, start from the queue), and its
   * process ending, go one at a time, each seeing what the one before left. Never wait inside for `schedule` or for
   * a process to end: they take this lock too.
   */
  const exclusive = keyedLock();

  // ---- the queue ----

  let scheduling: Promise<void> = Promise.resolve();
  /** Starts every queued run that can start now. Calls are queued, never run in parallel. */
  function schedule(): Promise<void> {
    // Baton's doing, whoever's request made room.
    scheduling = asActor(SYSTEM, () =>
      scheduling
        .catch(() => {})
        .then(startReady)
        .catch((e: unknown) => deps.onError("starting queued runs", e)),
    );
    return scheduling;
  }

  /** Why each queued run is waiting, from the last plan (shown in the API and the web UI). */
  let waitingFor = new Map<string, string>();
  let wakeTimer: ReturnType<typeof setTimeout> | null = null;
  let stopping = false;
  const browserEndedTasks = new Set<Promise<void>>();

  async function startReady(): Promise<void> {
    if (stopping) return;
    const now = clock.now();
    // Rests that are over go back in the queue (as runs that already started, so they go first).
    for (const run of await repos.runs.withStatus(["resting"])) {
      if (run.notBefore && Date.parse(run.notBefore) > now.getTime()) continue;
      await update(run.id, (r) => ({ ...r, status: "queued" }));
      await deps.stats.onWoke(run.id, iso(now));
      await note(run.id, "info", "the break is over; queued again");
      await events.emit("run.woke", run.id, { automation: run.automation, profile: run.profile });
    }
    const all = await repos.runs.withStatus([...HOLDING_RUN_STATUSES, "queued"]);
    const rules = new Map<string, ProfileRule>();
    for (const r of all)
      if (!rules.has(r.profile)) rules.set(r.profile, (await deps.profileSettings(r.profileId))?.runsPerProfile ?? "one-per-site");
    const open = (await browsers.list()).filter((b) => b.state !== "closing");
    const decided = plan({
      queued: all
        .filter((r) => r.status === "queued")
        .map((r) => ({
          id: r.id,
          profile: r.profile,
          sites: lockSitesOf(r.automation, r.sites),
          priority: r.priority,
          started: r.startedAt !== null,
          createdAt: r.createdAt,
          notBefore: r.notBefore,
        })),
      holding: all
        .filter((r) => r.status !== "queued")
        .map((r) => ({ id: r.id, profile: r.profile, sites: lockSitesOf(r.automation, r.sites) })),
      browsers: open.map((b) => ({ profile: b.profile, held: b.holders.length > 0, idleSince: b.idleSince })),
      maxBrowsers: effectiveGlobal(await repos.settings.getGlobal()).maxBrowsers,
      ruleOf: (profile) => rules.get(profile) ?? "one-per-site",
      now,
    });
    waitingFor = decided.waiting;
    for (const { run: id, closeFirst } of decided.start) {
      if (stopping) return;
      if (closeFirst !== null && !(await makeRoom(closeFirst))) continue;
      await exclusive(id, async () => {
        if (stopping) return;
        const run = await repos.runs.get(id);
        if (run?.status === "queued") await launch(run);
      });
    }
    if (!stopping) armWakeTimer(await repos.runs.withStatus(["queued", "resting"]));
  }

  /** Schedules the next check for the soonest start time or wake-up, so a run doesn't wait for the 30 s check. */
  function armWakeTimer(runs: RunRecord[]): void {
    if (wakeTimer) clearTimeout(wakeTimer);
    wakeTimer = null;
    if (stopping) return;
    const times = runs.map((r) => (r.notBefore ? Date.parse(r.notBefore) : Number.NaN)).filter((t) => t > clock.now().getTime());
    if (times.length === 0) return;
    const delay = Math.min(Math.min(...times) - clock.now().getTime() + 50, 2 ** 31 - 1);
    wakeTimer = setTimeout(() => void schedule(), delay);
    wakeTimer.unref?.();
  }

  /** A line in the run's log from baton itself (steps starting, takeovers, rests), so the log tells the whole story. */
  async function note(id: string, level: LogLine["level"], message: string, step: string | null = null, item: number | null = null) {
    await folder(id).appendLog({ at: iso(clock.now()), level, step, item, message });
  }

  async function makeRoom(profile: string): Promise<boolean> {
    try {
      await browsers.close(profile, { reason: "closed to make room for a queued run", onlyIfIdle: true });
      return true;
    } catch {
      return false; // someone took it meanwhile
    }
  }

  /** Gets the run's browser and starts its process (in `targetId`'s tab if given); false when it has to wait (or failed). */
  async function launch(run: RunRecord, targetId: string | null = null, controlledOutcome?: ControlOutcome): Promise<boolean> {
    if (stopping) return false;
    let input: unknown;
    let sensitive: string[];
    try {
      input = await inputOf(run);
      sensitive = await sensitiveOf(run); // known to the masker before the process says anything
    } catch (e) {
      const reason = `could not open the run's sensitive input: ${(e as Error).message}`;
      await finish(run.id, { status: "failed", reason, error: null }, controlledOutcome);
      return false;
    }
    let port: number;
    try {
      port = await browsers.holdForRun(run.profileId, run.id);
    } catch (e) {
      if (e instanceof ApiError && (e.code === "over_limit" || e.code === "conflict")) return false;
      const reason = `could not get the browser: ${(e as Error).message}`;
      const message = maskMessage(reason, await maskerFor(run));
      await folder(run.id).appendLog({ at: iso(clock.now()), level: "error", step: null, item: null, message });
      await finish(run.id, { status: "failed", reason, error: null }, controlledOutcome);
      return false;
    }
    // The stop came while the browser was opening: the run stays as it is and goes on after the next start.
    if (stopping) return false;
    const path =
      run.automationPath === MANUAL_PATH ? MANUAL_PATH : ((await repos.automations.get(run.automation))?.path ?? run.automationPath);
    const redactSelectors = (await deps.profileSettings(run.profileId))?.redactSelectors ?? [];
    const startedAt = iso(clock.now());
    await update(run.id, (r) => ({
      ...r,
      status: "running",
      startedAt: r.startedAt ?? startedAt,
      reason: null,
      error: null,
      atEnd: false,
    }));
    await deps.stats.onRunning(run.id, startedAt, controlledOutcome);
    let queue = Promise.resolve();
    const enqueue = (work: () => Promise<void>) => {
      queue = queue.then(work).catch((e: unknown) => deps.onError(`handling run ${run.id}`, e));
    };
    // What the process reports is the script's doing, not that of whoever's request started it.
    // Each process's messages and exit concern only that process: a resumed run's new process must not be
    // mistaken for its old one, whose exit can still be on its way.
    let entry: Live | undefined;
    const releaseSecrets = given.hold(run.id);
    const process = deps.processes.start({
      onMessage: (m) => enqueue(() => asActor(SCRIPT, () => onMessage(run, m, entry))),
      onOutput: (stream, line) =>
        enqueue(async () =>
          folder(run.id).appendLog({
            at: iso(clock.now()),
            level: stream === "stderr" ? "warn" : "info",
            step: null,
            item: null,
            message: maskMessage(line, await maskerFor(run)),
          }),
        ),
      onExit: (code) => {
        enqueue(() => asActor(SYSTEM, () => onExit(run.id, code, entry)));
        enqueue(async () => releaseSecrets());
      },
    });
    entry = { process, stopping: false, ended: false, watching: false, activity: null, solved: null, kept: false };
    live.set(run.id, entry);
    process.send({
      type: "start",
      runId: run.id,
      profile: run.profile,
      automationPath: path,
      cdpPort: port,
      downloadsDir: deps.paths.downloadDir(run.profileId),
      input,
      state: run.state,
      position: run.position,
      unfinishedStep: run.currentStep,
      targetId,
      pace: run.pace,
      handoverAtEnd: run.handoverAtEnd,
      cover: { selectors: redactSelectors, values: [...given.of(run.id), ...sensitive] },
      proxied: await browsers.isProxied(run.profileId),
    });
    await events.emit("run.started", run.id, { automation: run.automation, profile: run.profile, pid: entry.process.pid });
    return true;
  }

  // ---- what a run process reports ----

  async function onMessage(of: Pick<RunRecord, "id" | "profile" | "input">, sent: FromRunner, entry: Live | undefined): Promise<void> {
    const id = of.id;
    // Late messages of an earlier process of this run (a resumed run) change nothing any more.
    if (!entry || live.get(id) !== entry) return;
    // Secrets are taken out here, before anything is stored or sent on.
    const m = scrubFromRunner(sent, await maskerFor(of));
    if (live.get(id) !== entry) return;
    switch (m.type) {
      case "tab": {
        // Sent once the run is connected: its connection set the download folder, so take it back.
        const run = await update(id, (r) => ({ ...r, targetId: m.targetId }));
        if (run) await claimDownloads(run);
        return;
      }
      case "started": {
        await note(id, "info", "started", m.step, m.itemIndex);
        let retried = false;
        const run = await update(id, (r) => {
          retried = r.currentStep === m.step && (r.itemIndex ?? 0) === m.itemIndex;
          return { ...r, currentStep: m.step, itemIndex: m.itemIndex, itemsTotal: m.itemsTotal };
        });
        const at = iso(clock.now());
        if (retried) await deps.stats.onStepRetried(id, at);
        else await deps.stats.onActivity(id, at);
        if (run) await events.emit("run.step", id, { step: m.step, item: m.itemIndex, profile: run.profile });
        return;
      }
      case "checkpoint": {
        let isRestart = false;
        await update(id, (r) => {
          isRestart = m.position.restarts > (r.position?.restarts ?? 0);
          return { ...r, position: m.position, state: m.state, currentStep: null, itemIndex: m.position.itemIndex };
        });
        const at = iso(clock.now());
        if (isRestart) await deps.stats.onStepRetried(id, at);
        else await deps.stats.onStepFinished(id, at);
        return;
      }
      case "log":
        await folder(id).appendLog(m.line);
        return;
      case "console":
        await folder(id).appendConsole(m.entry);
        return;
      case "file":
        await folder(id).write(m.name, m.data);
        return;
      case "end":
        await exclusive(id, () => onEnd(id, m.ending, entry));
        return;
      case "status":
        if (!entry.ended) entry.activity = m.text;
        return;
      case "solved":
        await onSolved(id, entry);
        return;
      case "secret_get": {
        const run = await repos.runs.get(id);
        if (!run) {
          entry.process.send({ type: "secret_value", id: m.id, ok: false, error: `secret "${m.name}": run ${id} not found` });
          return;
        }
        const res = await resolveScriptSecret(run, m.name, "script");
        entry.process.send(
          res.ok
            ? { type: "secret_value", id: m.id, ok: true, value: res.value }
            : { type: "secret_value", id: m.id, ok: false, error: res.error },
        );
        return;
      }
      case "described":
      case "describe_failed":
        return;
    }
  }

  async function onEnd(id: string, ending: RunEnding, entry: Live): Promise<void> {
    if (live.get(id) !== entry) return;
    entry.ended = true;
    entry.activity = null;
    if (entry.stopping && (ending.status === "needs_takeover" || ending.status === "resting")) {
      // It was stopped just as it handed over or took a break: stopped it is, with no tab left behind.
      const run = await repos.runs.get(id);
      if (run && ending.status === "needs_takeover") await closeKeptTab(run);
      await finish(id, { status: "stopped" });
      return;
    }
    // A takeover with an `until`: the process stays to check it.
    entry.watching = ending.status === "needs_takeover" && ending.resumesWhenSolved === true;
    await finish(id, ending);
    if (entry.watching) await syncWatch(id);
  }

  const onExit = (id: string, code: number | null, entry: Live | undefined) => exclusive(id, () => onExitNow(id, code, entry));
  async function onExitNow(id: string, code: number | null, entry: Live | undefined): Promise<void> {
    if (!entry || live.get(id) !== entry) return; // an earlier process of this run
    live.delete(id);
    if (entry.solved) clearTimeout(entry.solved.timer);
    const run = await repos.runs.get(id);
    if (run) await claimDownloads(run); // its connection closing may have reset the download folder
    if (entry.ended) return;
    if (run?.status !== "running") return;
    if (entry.stopping) {
      await finish(id, { status: "stopped" });
      return;
    }
    const browserOpen = (await browsers.portOf(run.profileId)) !== null;
    const reason = `the run process ended unexpectedly (exit code ${code ?? "none"})`;
    await finish(
      id,
      browserOpen ? { status: "needs_takeover", reason, error: null, state: run.state } : { status: "failed", reason, error: null },
    );
  }

  /** Records how a run ended, lets go of its browser (except for a takeover, which keeps the screen) and moves the queue. */
  async function finish(id: string, ending: RunEnding, controlledOutcome?: ControlOutcome): Promise<void> {
    const now = iso(clock.now());
    const run = await update(id, (r) => {
      const base = { ...r, status: ending.status as RunStatus, atEnd: ending.status === "needs_takeover" && ending.atEnd === true };
      switch (ending.status) {
        case "done":
          return {
            ...base,
            result: ending.result,
            state: ending.state,
            endedAt: now,
            reason: null,
            error: null,
            currentStep: null,
            controlRequest: null,
          };
        case "needs_takeover": {
          // Someone asked for control from the script: they have it now.
          const request = r.controlRequest;
          const controller = request && {
            ...publicRequest(request),
            since: now,
            lastActiveAt: now,
            claimId: request.claimId,
            leaseMs: request.leaseMs,
            ...(request.userId ? { userId: request.userId } : {}),
            ...(request.linkId ? { linkId: request.linkId } : {}),
          };
          return {
            ...base,
            reason: ending.reason,
            error: ending.error,
            endedAt: null,
            controller,
            waitingSince: controller ? null : now,
            controlRequest: null,
          };
        }
        case "failed":
          return {
            ...base,
            reason: ending.reason,
            error: ending.error,
            endedAt: now,
            controller: null,
            waitingSince: null,
            controlRequest: null,
          };
        case "stopped":
          return {
            ...base,
            reason: r.reason ?? "stopped on request",
            endedAt: now,
            controller: null,
            waitingSince: null,
            controlRequest: null,
          };
        case "resting":
          return {
            ...base,
            state: ending.state,
            currentStep: null,
            notBefore: new Date(clock.now().getTime() + ending.restMs).toISOString(),
            targetId: null,
            reason: null,
            controlRequest: null,
          };
      }
    });
    if (!run) return;
    // Asked for while it ran, and theirs now. The run has already stopped, so this doesn't hang on the entry.
    if (run.controller && ending.status === "needs_takeover")
      await audit.attempt({ action: "run.claim", target: id, data: { profile: run.profile, holder: run.controller.name, granted: true } });
    if (ending.status === "done" || ending.status === "failed" || ending.status === "stopped") given.drop(id);
    if (ending.status === "needs_takeover") {
      await deps.stats.onNeedsTakeover(id, now, run.controller ? { name: run.controller.name, via: run.controller.via } : null);
    } else if (ending.status === "resting") {
      await deps.stats.onResting(id, now);
    } else {
      await deps.stats.onEnded(id, now, ending.status === "stopped" ? "stopped" : controlledOutcome);
    }
    if (!isUnfinishedRun(run.status)) opened.delete(run.id);
    if (ending.status !== "needs_takeover") await browsers.release(run.profileId, run.id);
    if (ending.status === "resting") {
      // A break closes the browser like a person stepping away, unless another run or a viewer is using it.
      await browsers.close(run.profile, { reason: `${run.id} is resting`, onlyIfIdle: true }).catch(() => {});
      await note(id, "info", `resting until ${run.notBefore}; the browser is let go`);
    }
    if (run.controller && ending.status === "needs_takeover")
      await events.emit("run.claimed", id, { by: run.controller.name, via: run.controller.via, profile: run.profile });
    await events.emit(ENDED_EVENT[ending.status], id, {
      automation: run.automation,
      profile: run.profile,
      ...(run.reason ? { reason: run.reason } : {}),
      ...(ending.status === "needs_takeover" && ending.resumesWhenSolved ? { resumesWhenSolved: true } : {}),
      ...(ending.status === "needs_takeover" && ending.atEnd ? { atEnd: true } : {}),
      ...(ending.status === "done" ? { result: ending.result } : {}),
    });
    void schedule();
  }

  // ---- requests ----

  /** Key-order-independent JSON string for comparing run inputs by content. */
  function canonicalJson(value: unknown): string {
    if (value === null || value === undefined || typeof value !== "object") return JSON.stringify(value ?? null);
    if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }

  async function matchRequestKey(
    existing: RunRecord,
    req: { automation: string; profile: string; input: unknown; requestKey: string },
  ): Promise<RunRecord> {
    if (
      existing.automation === req.automation &&
      existing.profile === req.profile &&
      canonicalJson(await inputOf(existing)) === canonicalJson(req.input ?? null)
    ) {
      return existing;
    }
    throw new ApiError("conflict", `requestKey "${req.requestKey}" was already used with a different automation, profile or input`);
  }

  async function start({
    automation,
    profile,
    input: givenInput,
    inputFrom,
    hooks,
    noDefaultHooks,
    priority,
    notBefore,
    pace,
    handoverAtEnd,
    requestKey,
  }: {
    automation: string;
    profile: string;
    input?: unknown;
    inputFrom?: string | undefined;
    hooks?: HookSpec[] | undefined;
    noDefaultHooks?: boolean | undefined;
    priority?: number | undefined;
    notBefore?: string | undefined;
    pace?: Pace | undefined;
    handoverAtEnd?: boolean | undefined;
    requestKey?: string | undefined;
  }): Promise<RunDetail> {
    if (stopping) throw new ApiError("conflict", "baton is stopping; cannot start a run");
    let input = givenInput;
    let alsoSeal: InputPath[] = [];
    if (inputFrom !== undefined) {
      if (givenInput !== undefined) throw new ApiError("invalid", "give either input or inputFrom, not both");
      const source = await requireRun(inputFrom);
      if (source.automation !== automation)
        throw new ApiError("invalid", `run ${inputFrom} is of ${source.automation}; its input can't be used for ${automation}`);
      input = await inputOf(source);
      alsoSeal = sealedPaths(source.input);
    } else if (usesReservedKey(input)) {
      throw new ApiError("invalid", 'the input can\'t have a field named "$baton"');
    }
    if (requestKey !== undefined) {
      const existing = await repos.runs.byRequestKey(requestKey);
      if (existing) return detail(await matchRequestKey(existing, { automation, profile, input, requestKey }));
    }
    const a = await repos.automations.get(automation);
    if (!a) {
      const hint =
        automation === MANUAL_NAME
          ? "; for a manual run, use `baton takeover start <profile>`"
          : "; add it with `baton automation add <file>`";
      throw new ApiError("not_found", `no automation named ${automation}${hint}`);
    }
    if (!a.info)
      throw new ApiError("invalid", `automation ${automation} didn't load (${a.error ?? "unknown error"}); fix the file, then reload it`);
    return queue({
      automation: a.name,
      automationPath: a.path,
      profile,
      input: input ?? null,
      // The schema of this moment says what's sealed.
      inputSchema: a.info.inputSchema,
      alsoSeal,
      hooks: hooks?.length || noDefaultHooks ? { list: hooks ?? [], noDefaults: noDefaultHooks ?? false } : null,
      priority,
      notBefore: notBefore ?? null,
      sites: a.info.sites,
      pace: pace ?? a.info.pace,
      handoverAtEnd: handoverAtEnd ?? false,
      requestKey: requestKey ?? null,
    });
  }

  /**
   * A manual run: baton's own `manual` automation opens a tab (at `url`) and the run waits there for a takeover, so
   * the page commands work without an automation. Only its own hooks fire (none), not the global ones: nobody else
   * should be called to a tab someone opened for themselves.
   */
  async function manual({ profile, url }: { profile: string; url?: string | undefined }): Promise<RunDetail> {
    if (stopping) throw new ApiError("conflict", "baton is stopping; cannot start a run");
    return queue({
      automation: MANUAL_NAME,
      automationPath: MANUAL_PATH,
      profile,
      input: url ? { url } : {},
      inputSchema: null,
      alsoSeal: [],
      hooks: { list: [], noDefaults: true },
      priority: undefined,
      notBefore: null,
      sites: [],
      pace: "normal",
      handoverAtEnd: true,
      requestKey: null,
    });
  }

  async function sealed(input: unknown, schema: unknown, id: string, also: InputPath[]): Promise<unknown> {
    try {
      if (also.length === 0 && sensitivePaths(schema).length === 0) return input;
      return sealInput(input, schema, await deps.secrets.keyForWrite(), id, also);
    } catch (e) {
      if (e instanceof ApiError) throw e;
      throw new ApiError("internal", `the input can't be protected, so the run wasn't started: ${(e as Error).message}`);
    }
  }

  /** Stores a new run in the queue and starts what can start. */
  async function queue(
    r: Pick<
      RunRecord,
      "automation" | "automationPath" | "input" | "hooks" | "notBefore" | "sites" | "pace" | "handoverAtEnd" | "requestKey"
    > & {
      profile: string;
      priority: number | undefined;
      inputSchema: unknown;
      alsoSeal: InputPath[];
    },
  ): Promise<RunDetail> {
    const { inputSchema, alsoSeal, ...fields } = r;
    const p = await repos.profiles.byName(r.profile);
    if (!p) throw new ApiError("not_found", `no profile named ${r.profile}`);
    const id = await newRunId(deps.newId, async (id) => (await repos.runs.get(id)) !== undefined);
    const run: RunRecord = {
      ...fields,
      id,
      // Sealed before it's stored: the marked values are never in the database as they are.
      input: await sealed(r.input, inputSchema, id, alsoSeal),
      profileId: p.id,
      profile: p.name,
      status: "queued",
      state: null,
      position: null,
      currentStep: null,
      itemIndex: null,
      itemsTotal: null,
      reason: null,
      error: null,
      result: null,
      targetId: null,
      createdAt: iso(clock.now()),
      startedAt: null,
      endedAt: null,
      controller: null,
      waitingSince: null,
      controlRequest: null,
      priority: r.priority ?? (await deps.profileSettings(p.id))?.defaultPriority ?? 0,
      atEnd: false,
    };
    const inserted = await audit.change(async (tx, record) => {
      const result = await tx.runs.insert(run);
      if (result === "inserted") await record({ action: "run.start", target: id, data: { automation: run.automation, profile: p.name } });
      return result;
    });
    if (inserted === "duplicate_request_key" && r.requestKey !== null) {
      const existing = await repos.runs.byRequestKey(r.requestKey);
      if (!existing) throw new ApiError("conflict", `requestKey "${r.requestKey}" conflicted with a concurrent request`);
      return detail(
        await matchRequestKey(existing, { automation: r.automation, profile: p.name, input: r.input, requestKey: r.requestKey }),
      );
    }
    await deps.stats.onCreated(run.id, run.createdAt);
    await events.emit("run.queued", run.id, { automation: run.automation, profile: p.name });
    await schedule();
    return detail(await requireRun(run.id));
  }

  async function stop(id: string): Promise<RunDetail> {
    // The process's end isn't waited for inside the lock: whatever else is asked of the run then hears it's stopping.
    const { ended } = await exclusive(id, async () => ({ ended: await stopNow(id) }));
    await ended?.();
    return exclusive(id, async () => detail(await requireRun(id))); // once its end is recorded
  }
  /** Stops the run, or tells its process to; then returns how to wait for that process. */
  async function stopNow(id: string): Promise<(() => Promise<unknown>) | null> {
    const run = await requireRun(id);
    if (!isUnfinishedRun(run.status)) throw new ApiError("conflict", `run ${id} has already ended (${run.status})`);
    const entry = live.get(id);
    if (run.status === "running" && entry?.stopping) return null;
    // Stopping works whether or not it can be recorded.
    await audit.attempt({ action: "run.stop", target: id, data: { automation: run.automation, profile: run.profile } });
    if (run.status === "running" && entry) {
      entry.stopping = true;
      entry.process.send({ type: "stop" });
      const timer = setTimeout(() => {
        if (live.get(id) === entry) entry.process.kill();
      }, stopGraceMs);
      timer.unref();
      return () => waitUntil(() => !live.has(id), stopGraceMs + 5_000);
    }
    if (run.status === "needs_takeover") {
      // Nothing runs (but a check for `until` or a kept page-tool process); close the kept tab and let go of the browser.
      endWatcher(id);
      void pages.close(id);
      await closeKeptTab(run);
    }
    await finish(id, { status: "stopped" });
    return null;
  }
  /** Closes the tab a run kept for its takeover, if its browser is still open. */
  async function closeKeptTab(run: RunRecord): Promise<void> {
    await (await keptTabCloser(run))();
  }
  /** Finds the tab first; what's returned closes it. */
  async function keptTabCloser(run: RunRecord): Promise<() => Promise<void>> {
    const port = await browsers.portOf(run.profileId);
    return async () => {
      if (port !== null && run.targetId)
        await deps.closeTab(port, run.targetId).catch((e: unknown) => deps.onError(`closing the tab of run ${run.id}`, e));
    };
  }

  async function log(id: string, after?: number): Promise<{ lines: LogLine[]; next: number; ended: boolean }> {
    const run = await requireRun(id);
    const { lines, next } = await folder(id).log(after ?? 0);
    return { lines, next, ended: run.status !== "queued" && run.status !== "running" };
  }

  const holdsBrowser = async (run: RunRecord) =>
    (await browsers.list()).some((b) => b.profile === run.profile && b.holders.some((h) => h.id === run.id));

  /** A browser closed or went away: runs waiting on its screen are parked (resumable later, in a new browser). */
  async function onBrowserEnded(profileName: string): Promise<void> {
    void pages.closeByProfile(profileName);
    for (const { id, profile } of await repos.runs.withStatus(["needs_takeover"])) {
      if (profile !== profileName) continue;
      await exclusive(id, async () => {
        const run = await repos.runs.get(id);
        // Resumed or stopped meanwhile, or waiting in a browser opened since.
        if (run?.status !== "needs_takeover" || (await holdsBrowser(run))) return;
        await parkNow(id, `the browser closed while it waited (${run.reason ?? "takeover"})`, { tabGone: true });
      });
    }
    if (!stopping) await schedule();
  }

  /** Changes a queued or resting run's priority or start time. */
  async function patch(id: string, change: { priority?: number | undefined; notBefore?: string | null | undefined }): Promise<RunDetail> {
    const run = await requireRun(id);
    if (run.status !== "queued" && run.status !== "resting")
      throw new ApiError("conflict", `only a queued or resting run can be changed (this one is ${run.status})`);
    const changed = await update(
      id,
      (r) => ({
        ...r,
        ...(change.priority !== undefined ? { priority: change.priority } : {}),
        ...(change.notBefore !== undefined ? { notBefore: change.notBefore } : {}),
      }),
      { action: "run.change", target: id, data: { profile: run.profile, ...change } },
    );
    await schedule();
    return detail(changed ?? run);
  }

  // ---- takeover ----

  /** The run that owns a tab of a profile's browser, and who controls it (for the live view). */
  async function tabOwner(profile: string, targetId: string): Promise<TabOwner | null> {
    const now = clock.now();
    for (const run of await repos.runs.withStatus(["running", "needs_takeover"])) {
      if (run.profile !== profile || run.targetId !== targetId) continue;
      const holder = run.status === "needs_takeover" && run.controller && !isExpired(run.controller, now) ? run.controller : null;
      return {
        run: run.id,
        status: run.status === "running" ? "running" : "needs_takeover",
        holder: holder && { claimId: holder.claimId, name: holder.name, via: holder.via },
        resumesAt: watcherOf(run)?.solved?.resumesAt.toISOString() ?? null,
      };
    }
    return null;
  }

  /**
   * The waiting run of this profile that this user holds by one of these claims, if any (for the live view). `only`:
   * the one run it may be.
   */
  async function heldRun(
    profile: string,
    claims: ReadonlySet<string>,
    userId: string,
    only?: string,
  ): Promise<{ run: string; claimId: string } | null> {
    const now = clock.now();
    for (const run of await repos.runs.withStatus(["needs_takeover"])) {
      const holder = activeController(run, now);
      if (only !== undefined && run.id !== only) continue;
      if (run.profile === profile && holder?.userId === userId && claims.has(holder.claimId))
        return { run: run.id, claimId: holder.claimId };
    }
    return null;
  }

  /** Why this claim no longer holds its waiting run, in words for its holder, or null while it does. */
  async function holdLost(id: string, claimId: string): Promise<string | null> {
    const run = await repos.runs.get(id);
    if (run?.status === "parked") return "the run was parked";
    if (run?.status !== "needs_takeover") return "the run went on";
    const holder = activeController(run, clock.now());
    if (holder?.claimId === claimId) return null;
    if (holder) return "someone else took over";
    return run.controller?.claimId === claimId ? "your claim on the run ran out" : "you released the run";
  }

  /** Whether this user holds this run, waiting, right now. */
  async function heldBy(id: string, userId: string): Promise<boolean> {
    const run = await repos.runs.get(id);
    return run?.status === "needs_takeover" && activeController(run, clock.now())?.userId === userId;
  }

  /** That the run waits and this link's session holds it by this claim: what someone without a sign-in acts with. */
  async function checkLinkClaim(id: string, claimId: string | undefined, linkId: string): Promise<void> {
    const run = await requireRun(id);
    const holder = run.status === "needs_takeover" ? activeController(run, clock.now()) : null;
    if (!claimId || holder?.claimId !== claimId || holder.linkId !== linkId)
      throw new ApiError("conflict", `take control of run ${id} first; a claim only lasts while the run waits and it's used`);
  }

  /** Gives back what a link's session holds or has asked for; a claim made any other way stays. */
  const releaseLink = (id: string, linkId: string): Promise<void> =>
    exclusive(id, async () => {
      const run = await repos.runs.get(id);
      const claimId = [run?.controller, run?.controlRequest].find((c) => c?.linkId === linkId)?.claimId;
      if (run && claimId && (run.controlRequest?.claimId === claimId || activeController(run, clock.now())))
        await releaseNow(id, claimId, "the takeover link's session ended");
    });

  async function checkPageControl(id: string, claimId: string): Promise<{ run: RunRecord; port: number; targetId: string }> {
    const run = await requireRun(id);
    if (run.status !== "needs_takeover") throw new ApiError("conflict", `run ${id} isn't waiting for a takeover (it's ${run.status})`);
    checkControl(run, claimId, clock.now());
    if (!run.controller) throw new ApiError("conflict", `take control of run ${id} first (baton takeover claim)`);
    const port = await browsers.portOf(run.profileId);
    if (port === null || !run.targetId) throw new ApiError("conflict", `run ${id} has no open tab any more; park it, and resume it later`);
    return { run, port, targetId: run.targetId };
  }

  /**
   * One page command in a waiting run's tab, for whoever holds it, in a kept per-claim process (so a hung page or
   * a crash in `eval` can't affect the server). Commands on one run go one at a time.
   */
  async function page(id: string, claimId: string, command: PageCommand, opts?: { agent?: boolean }): Promise<PageResult> {
    // The values stay known until the answer is masked, even if the page process closes itself.
    const releaseSecrets = given.hold(id);
    try {
      return await pageHeld(id, claimId, command, opts);
    } finally {
      releaseSecrets();
    }
  }

  async function pageHeld(id: string, claimId: string, command: PageCommand, opts?: { agent?: boolean }): Promise<PageResult> {
    const agent = opts?.agent === true;
    const effectiveCommand = agent
      ? await resolveAgentPageCommand(command, effectiveGlobal(await repos.settings.getGlobal()).agentUploadDir, deps.paths.home)
      : command;
    const checked = await checkPageControl(id, claimId);
    // Recorded as asked, before anything happens on the page: what can't be recorded isn't done.
    const extra = await sensitiveOf(checked.run).then(
      (sensitive) => [...given.of(id), ...sensitive],
      () => null,
    );
    const asked = effectiveCommand.kind === "batch" ? effectiveCommand.commands : [effectiveCommand];
    await update(
      id,
      (r) => ({ ...r, controller: r.controller && { ...r.controller, lastActiveAt: iso(clock.now()) } }),
      ...asked.map((c) => ({ action: "run.page", target: id, data: auditedCommand(c), shorten: shortenedCommand, extra })),
    );
    const holderName = checked.run.controller?.name ?? "holder";
    // Read before the command as well: if they can't be decrypted, nothing happens on the page either.
    const sensitive = await sensitiveOf(checked.run);
    const secretsBefore = await deps.secrets.allValuesForProfile(checked.run.profile);
    const maskForRun = async <T>(value: T): Promise<T> => {
      const now = await deps.secrets.allValuesForProfile(checked.run.profile);
      return maskSecrets(value, [...new Set([...secretsBefore, ...now, ...given.of(id), ...sensitive])]);
    };
    let result: PageResult;
    try {
      result = await pages.run({
        run: checked.run,
        claimId,
        port: checked.port,
        targetId: checked.targetId,
        proxied: await browsers.isProxied(checked.run.profileId),
        command: effectiveCommand,
        httpOnly: agent,
        noReadBack: async () => agent && (sensitive.length > 0 || (await deps.secrets.hasForProfile(checked.run.profile))),
        cover: async () => ({
          selectors: (await deps.profileSettings(checked.run.profileId))?.redactSelectors ?? [],
          // An agent didn't necessarily put there what's on the page, so its pictures cover everything of the profile.
          values: [...given.of(id), ...sensitive, ...(agent ? await deps.secrets.allValuesForProfile(checked.run.profile) : [])],
        }),
        resolveSecret: async (secretName) => {
          const resolved = await deps.secrets.resolve(secretName, checked.run.profile);
          if (!resolved) throw new ApiError("not_found", `no secret named "${secretName}" for profile ${checked.run.profile}`);
          if (resolved.sites.length === 0) {
            throw new ApiError("forbidden", `secret "${secretName}" has no allowed sites; only scripts can use it`);
          }
          if (resolved.value.length < MIN_MASKABLE_SECRET_LENGTH) {
            throw new ApiError(
              "invalid",
              `secret "${secretName}" is shorter than ${MIN_MASKABLE_SECRET_LENGTH} characters and cannot be masked safely; fillSecret refused`,
            );
          }
          given.add(id, resolved.value);
          given.keep(id);
          return {
            value: resolved.value,
            sites: resolved.sites,
            onUsed: async () => {
              // The field is filled by now, and the command is recorded: this adds that it happened.
              await audit.attempt({ action: "secret.use", target: resolved.name, data: { scope: resolved.scope, run: id } });
              await events.emit("secret.used", resolved.name, {
                scope: resolved.scope,
                ...(resolved.scopeName !== null ? { [resolved.scope]: resolved.scopeName } : {}),
                run: checked.run.id,
                by: holderName,
              });
            },
          };
        },
        prepare: (start) =>
          exclusive(id, async () => {
            await checkPageControl(id, claimId);
            start();
          }),
      });
    } catch (err) {
      if (err instanceof ApiError) {
        const maskedMsg = await maskForRun(err.message);
        const maskedDetails = err.details !== undefined ? await maskForRun(err.details) : undefined;
        throw new ApiError(err.code, maskedMsg, maskedDetails);
      }
      throw err;
    }
    const masked = await maskForRun(result);
    const counts: Record<string, number> = {};
    if (effectiveCommand.kind === "batch") {
      const done = masked.batch?.done ?? 0;
      for (const item of effectiveCommand.commands.slice(0, done)) counts[item.kind] = (counts[item.kind] ?? 0) + 1;
    } else {
      counts[effectiveCommand.kind] = 1;
    }
    await deps.stats.onPageCommand(id, iso(clock.now()), counts, masked.text?.length ?? 0);
    return masked;
  }

  /** What limits a claim by a takeover link's session or an agent: looked at inside the run's lock, with the claim itself. */
  type ClaimLimits = {
    /** The takeover link whose session claims. */
    linkId?: string;
    /**
     * Throws once the caller may not claim any more: a claim sent as a link is revoked must not outlive it.
     * `waitingOnly`: only take a run that waits, never ask a running script for control.
     */
    check: () => Promise<{ waitingOnly: boolean }>;
  };
  const claim = (id: string, name: string, via: Via, when: TakeWhen = "step", userId?: string, limits?: ClaimLimits) =>
    exclusive(id, () => claimNow(id, name, via, when, userId, limits));
  async function claimNow(
    id: string,
    name: string,
    via: Via,
    when: TakeWhen,
    userId: string | undefined,
    limits: ClaimLimits | undefined,
  ): Promise<{ claimId: string; run: RunDetail }> {
    const allowed = await limits?.check();
    const run = await requireRun(id);
    if (allowed?.waitingOnly && run.status !== "needs_takeover")
      throw new ApiError("conflict", `run ${id} isn't waiting for a takeover (it's ${run.status})`);
    const linkId = limits?.linkId;
    const now = clock.now();
    const claimIdleMin = effectiveGlobal(await repos.settings.getGlobal()).claimIdleMin;
    const user = { ...(userId === undefined ? {} : { userId }), ...(linkId === undefined ? {} : { linkId }) };
    if (run.status === "running") return requestControl(run, name, via, when, leaseFor(via, claimIdleMin), user);
    checkClaim(run, now, linkId);
    void pages.close(id);
    const controller: StoredController = {
      name,
      via,
      since: iso(now),
      lastActiveAt: iso(now),
      claimId: deps.newClaimId(),
      leaseMs: leaseFor(via, claimIdleMin),
      ...user,
    };
    const claimed = await update(id, (r) => ({ ...r, controller, waitingSince: null }), {
      action: "run.claim",
      target: id,
      data: { profile: run.profile, holder: name },
    });
    await deps.stats.onClaimed(id, iso(now), { name, via });
    await note(id, "info", `${name} (${via}) took control`);
    await events.emit("run.claimed", id, { by: name, via, profile: run.profile });
    if (!claimed) throw new ApiError("not_found", `no run ${id}`);
    await syncWatch(id);
    return { claimId: controller.claimId, run: await detail(claimed) };
  }

  /**
   * Asks the running script for control. The run process stops at the next boundary (or at once, for "now"),
   * and the run then waits with the requester already in control.
   */
  async function requestControl(
    run: RunRecord,
    name: string,
    via: Via,
    when: TakeWhen,
    leaseMs: number,
    user: { userId?: string; linkId?: string },
  ) {
    if (run.controlRequest)
      throw new ApiError(
        "conflict",
        `${run.controlRequest.name} has already asked for control of run ${run.id}; wait for them, or ask them to cancel`,
      );
    const entry = live.get(run.id);
    if (!entry) throw new ApiError("conflict", `run ${run.id} has no running process to hand over from; try again in a moment`);
    const request: StoredControlRequest = { name, via, when, since: iso(clock.now()), claimId: deps.newClaimId(), leaseMs, ...user };
    const asked = await update(run.id, (r) => ({ ...r, controlRequest: request }), {
      action: "run.claim",
      target: run.id,
      data: { profile: run.profile, holder: name, asked: when },
    });
    entry.process.send({ type: "control", request: { when, by: name } });
    const at = when === "now" ? "now" : when === "end" ? "at the end" : `after this ${when}`;
    await note(run.id, "info", `${name} (${via}) asked the script for control ${at}`);
    await events.emit("run.control_requested", run.id, { by: name, via, when, profile: run.profile });
    return { claimId: request.claimId, run: await detail(asked ?? run) };
  }

  /** Checks the claim and records that its holder is still active. */
  async function touch(id: string, claimId: string): Promise<RunDetail> {
    const run = await requireRun(id);
    checkControl(run, claimId, clock.now());
    const now = iso(clock.now());
    const touched = await update(id, (r) => ({ ...r, controller: r.controller && { ...r.controller, lastActiveAt: now } }));
    await deps.stats.onActivity(id, now);
    return detail(touched ?? run);
  }

  const release = (id: string, claimId: string, why = "released"): Promise<RunDetail> => exclusive(id, () => releaseNow(id, claimId, why));
  async function releaseNow(id: string, claimId: string, why: string): Promise<RunDetail> {
    const run = await requireRun(id);
    if (run.controlRequest?.claimId === claimId) {
      // Not granted yet: cancel the request; the script carries on.
      const cancelled = await update(id, (r) => ({ ...r, controlRequest: null }), {
        action: "run.release",
        target: id,
        data: { profile: run.profile, holder: run.controlRequest.name, why: "request cancelled" },
      });
      live.get(id)?.process.send({ type: "control", request: null });
      await events.emit("run.released", id, { by: run.controlRequest.name, why: "request cancelled", profile: run.profile });
      return detail(cancelled ?? run);
    }
    checkControl(run, claimId, clock.now());
    return releaseControl(run, why, "released");
  }

  async function releaseControl(run: RunRecord, givenWhy: string, outcome: "released" | "expired"): Promise<RunDetail> {
    const why = (await maskerFor(run))(givenWhy);
    const holder = run.controller;
    const now = iso(clock.now());
    const released = await update(run.id, (r) => ({ ...r, controller: null, waitingSince: now }), {
      action: "run.release",
      target: run.id,
      data: { profile: run.profile, holder: holder?.name ?? null, why },
    });
    await deps.stats.onReleased(run.id, now, outcome);
    void pages.close(run.id);
    const watcher = live.get(run.id);
    if (watcher?.watching) watcher.kept = false;
    await syncWatch(run.id);
    await note(run.id, "info", `${holder?.name ?? "control"} released (${why}); waiting for someone`);
    await events.emit("run.released", run.id, { by: holder?.name ?? null, why, profile: run.profile });
    return detail(released ?? run);
  }

  async function resume(
    id: string,
    at: { claim?: string | undefined; from?: string | undefined; item?: number | undefined },
    /** Looked at inside the run's lock. `stuckOnly`: a run that waits or is parked, not one on a break. */
    check?: () => Promise<{ stuckOnly: boolean }>,
  ): Promise<RunDetail> {
    await exclusive(id, async () => {
      const allowed = await check?.();
      if (allowed?.stuckOnly && (await requireRun(id)).status === "resting")
        throw new ApiError(
          "forbidden",
          `run ${id} is on a break and goes on by itself; ending it early is not allowed for agent tokens here`,
        );
      await resumeNow(id, at);
    });
    const run = await requireRun(id);
    if (run.status !== "queued") return detail(run);
    await scheduling; // it went back in the queue, and may start right away
    return detail(await requireRun(id));
  }
  async function resumeNow(
    id: string,
    { claim: claimId, from, item }: { claim?: string | undefined; from?: string | undefined; item?: number | undefined },
  ): Promise<void> {
    if (stopping) throw new ApiError("conflict", "baton is stopping; cannot resume a run");
    const run = await requireRun(id);
    if (run.status === "resting") {
      // Ending a break early: back in the queue now.
      await update(id, (r) => ({ ...r, status: "queued", notBefore: null }), {
        action: "run.resume",
        target: id,
        data: { profile: run.profile, early: true },
      });
      await deps.stats.onWoke(id, iso(clock.now()));
      await note(id, "info", "the break was ended early");
      await events.emit("run.woke", id, { automation: run.automation, profile: run.profile, early: true });
      void schedule();
      return;
    }
    if (run.status !== "needs_takeover" && run.status !== "parked")
      throw new ApiError("conflict", `run ${id} isn't waiting, parked or resting (it's ${run.status})`);
    if (run.status === "needs_takeover") checkControl(run, claimId, clock.now());
    await resumeWaiting(run, { from, item }, run.controller?.name ?? null);
  }

  /** The automation's steps, for resuming: baton's own for a manual run, else the registered automation's. */
  async function infoOf(run: RunRecord): Promise<AutomationInfo> {
    if (run.automationPath === MANUAL_PATH) return describeAutomation(manualAutomation);
    const automation = await repos.automations.get(run.automation);
    if (!automation?.info) throw new ApiError("invalid", `automation ${run.automation} isn't loaded; reload it first`);
    return automation.info;
  }

  /** Hands a waiting or parked run back to the script (checks of who may do it, and the lock, are the caller's). */
  async function resumeWaiting(
    run: RunRecord,
    { from, item }: { from?: string | undefined; item?: number | undefined },
    by: string | null,
  ): Promise<void> {
    const id = run.id;
    const info = await infoOf(run);
    const { position, unfinishedStep } = resumePosition(run, { from, item }, { start: info.start, names: info.steps.map((s) => s.name) });
    const moved = await update(id, (r) => ({ ...r, position, currentStep: unfinishedStep, controller: null, waitingSince: null }), {
      action: "run.resume",
      target: id,
      data: { profile: run.profile, from: position.step, item: position.itemIndex },
    });
    if (!moved) throw new ApiError("not_found", `no run ${id}`);
    endWatcher(id);
    // Wait until any page-tool process has exited before launching the run: a closing CDP connection resets
    // the browser's download folder and must not do that under a running run.
    await pages.close(id);
    const finishing = run.atEnd && item === undefined;
    await note(
      id,
      "info",
      `${finishing ? "finishing" : `resumed at ${position.step} (item ${position.itemIndex + 1})`}${by ? ` by ${by}` : ""}`,
    );
    await events.emit("run.resumed", id, { from: position.step, item: position.itemIndex, by, profile: run.profile });
    if (run.status === "parked") {
      await update(id, (r) => ({ ...r, status: "queued", reason: null }));
      void schedule();
    } else {
      // Same tab, so the script goes on from the screen as the person or agent left it.
      const launched = await launch(moved, run.targetId, "resumed");
      if (!launched && (await repos.runs.get(id))?.status === "needs_takeover") {
        // Its browser is gone and it can't have a new one yet: it waits its turn, like a parked run that's resumed.
        await browsers.release(run.profileId, id);
        await update(id, (r) => ({ ...r, status: "queued", reason: null, targetId: null }));
        await deps.stats.onResumedQueued(id, iso(clock.now()));
        await note(id, "warn", "its browser isn't open any more; queued to go on in a new tab");
        void schedule();
      }
    }
  }

  /**
   * Gives a waiting run up for now: its screen is kept as files, its tab closed and its browser let go, so the
   * browser can idle-close. Resuming queues it again for a new tab.
   */
  const park = (id: string, reason: string, by: { claim?: string | undefined } = {}): Promise<RunDetail> =>
    exclusive(id, () => parkNow(id, reason, by));
  async function parkNow(
    id: string,
    givenReason: string,
    { claim: claimId, tabGone = false }: { claim?: string | undefined; tabGone?: boolean } = {},
  ): Promise<RunDetail> {
    const run = await requireRun(id);
    if (run.status !== "needs_takeover")
      throw new ApiError("conflict", `only a run waiting for a takeover can be parked (this one is ${run.status})`);
    if (!tabGone) checkControl(run, claimId, clock.now());
    const reason = (await maskerFor(run))(givenReason);
    // Looked up first: if the browser can't be asked, nothing changes.
    const closeTab = tabGone ? null : await keptTabCloser(run);
    // Stored before anything is closed: if it can't be recorded, the run stays as it is. The reason is free text, which
    // could quote the page, so the entry doesn't have it.
    const parked = await update(id, (r) => ({ ...r, status: "parked", reason, controller: null, waitingSince: null, targetId: null }), {
      action: "run.park",
      target: id,
      data: { profile: run.profile },
    });
    endWatcher(id);
    void pages.close(id);
    await closeTab?.();
    await browsers.release(run.profileId, run.id);
    await deps.stats.onParked(id, iso(clock.now()));
    await note(id, "warn", `parked: ${reason}`);
    await events.emit("run.parked", id, { reason, automation: run.automation, profile: run.profile });
    void schedule();
    return detail(parked ?? run);
  }

  /**
   * The periodic check: claims nobody uses any more go back to waiting (and the takeover hook fires again);
   * runs nobody took over within the takeover timeout are parked.
   */
  async function tick(): Promise<void> {
    if (stopping) return;
    for (const { id } of await repos.runs.withStatus(["needs_takeover"]))
      await exclusive(id, () => checkWaiting(id)).catch((e: unknown) => deps.onError(`checking waiting run ${id}`, e)); // the others go on
  }
  async function checkWaiting(id: string): Promise<void> {
    const run = await repos.runs.get(id);
    if (run?.status !== "needs_takeover") return;
    const now = clock.now();
    if (run.controller) {
      if (!isExpired(run.controller, now)) return;
      await releaseControl(run, "unused for too long", "expired");
      await events.emit("run.needs_takeover", id, {
        automation: run.automation,
        profile: run.profile,
        reason: run.reason,
        again: true,
        ...(watcherOf(run) ? { resumesWhenSolved: true } : {}),
      });
      return;
    }
    const limit = (await deps.profileSettings(run.profileId))?.takeoverTimeoutMin ?? null;
    const since = run.waitingSince ?? run.endedAt ?? run.startedAt;
    if (limit === null || since === null) return;
    if (now.getTime() - Date.parse(since) < limit * 60_000) return;
    if (run.atEnd) {
      // Nothing went wrong: it finishes as it would have without the hold.
      await note(id, "info", `nobody took it over within ${limit} min`);
      try {
        await resumeWaiting(run, {}, "baton");
      } catch (e) {
        if ((await repos.runs.get(id))?.status !== "needs_takeover") throw e; // it got further than waiting
        await parkNow(id, `nobody took it over within ${limit} min, and it couldn't finish by itself: ${(e as Error).message}`);
      }
    } else await parkNow(id, `nobody took it over within ${limit} min (${run.reason ?? "needs takeover"})`);
  }

  events.subscribe((e) => {
    if ((e.type === "browser.closed" || e.type === "browser.gone") && e.subject) {
      const task = onBrowserEnded(e.subject)
        .catch((err: unknown) => deps.onError("updating runs after a browser closed", err))
        .finally(() => browserEndedTasks.delete(task));
      browserEndedTasks.add(task);
    }
  });

  /**
   * At start: runs that were running lost their process. They go back in the queue and continue from their last
   * finished step; the automation decides about the step that was cut off (repeated, or a `once` step's outcome
   * is asked). Their old tab is closed. Holds of runs that have ended are let go.
   */
  async function recover(): Promise<void> {
    for (const run of await repos.runs.withStatus(["running"])) {
      const port = await browsers.portOf(run.profileId);
      if (port !== null && run.targetId)
        await deps.closeTab(port, run.targetId).catch((e: unknown) => deps.onError(`closing the old tab of run ${run.id}`, e));
      await browsers.release(run.profileId, run.id);
      await update(run.id, (r) => ({ ...r, status: "queued", targetId: null }));
      await events.emit("run.queued", run.id, {
        automation: run.automation,
        profile: run.profile,
        recovered: true,
        from: run.currentStep ?? run.position?.step ?? null,
      });
    }
    const active = new Set((await repos.runs.withStatus(["running", "needs_takeover"])).map((r) => r.id));
    for (const b of await browsers.list()) {
      for (const h of b.holders) {
        if (h.kind !== "run" || active.has(h.id)) continue;
        const profile = await repos.profiles.byName(b.profile);
        if (profile) await browsers.release(profile.id, h.id);
      }
    }
    await deps.stats.onRecover();
    await schedule();
  }

  /** Removes ended runs and their folders after the retention time (failed runs are kept twice as long). */
  async function purge(retentionDays: number): Promise<number> {
    const now = clock.now().getTime();
    const day = 24 * 60 * 60 * 1000;
    let removed = 0;
    for (const run of await repos.runs.endedBefore(new Date(now - retentionDays * day).toISOString())) {
      const keepDays = run.status === "failed" ? retentionDays * 2 : retentionDays;
      if (run.endedAt && Date.parse(run.endedAt) > now - keepDays * day) continue;
      try {
        await folder(run.id).remove();
        await repos.runs.delete(run.id);
        opened.delete(run.id);
        removed++;
      } catch (e) {
        deps.onError(`removing old run ${run.id}`, e); // the others still go, and the server still starts
      }
    }
    return removed;
  }

  /** On server stop: block new runs/scheduling and let go of run and page-tool processes. */
  function detachAll(): void {
    stopping = true;
    if (wakeTimer) clearTimeout(wakeTimer);
    wakeTimer = null;
    for (const entry of live.values()) entry.process.detach();
    pages.detachAll();
  }

  /** Waits for any in-flight `browser.closed` handlers (e.g. parking takeover runs during stop) to finish. */
  async function drain(): Promise<void> {
    while (browserEndedTasks.size > 0) await Promise.all([...browserEndedTasks]);
  }

  return {
    start,
    manual,
    stop,
    claim,
    checkLinkClaim,
    releaseLink,
    heldRun,
    holdLost,
    heldBy,
    touch,
    release: (id: string, claimId: string) => release(id, claimId),
    resume,
    keep,
    park: (id: string, body: { claim?: string | undefined; reason?: string | undefined }) =>
      park(id, body.reason ?? "parked on request", { claim: body.claim }),
    tick,
    page,
    checkHeld,
    secretsForRun: async (id: string) => {
      const run = await requireRun(id);
      return deps.secrets.fillableForProfile(run.profile);
    },
    patch,
    tabOwner,
    get: async (id: string) => detail(await requireRun(id)),
    /** Whose run it is. The profile's id: a name can be given to a new profile once the old one is deleted. */
    ownerOf: async (id: string) => {
      const { profileId, profile, automation } = await requireRun(id);
      return { profileId, profile, automation };
    },
    /** One page of runs, newest first: one run more than the page is read to know whether another page follows. */
    list: async ({
      before,
      since,
      limit = DEFAULT_RUNS_PAGE,
      ...rest
    }: Omit<RunFilter, "before" | "since"> & { before?: string | undefined; since?: string | undefined }): Promise<RunsPage> => {
      const after = before === undefined ? undefined : await repos.runs.get(before);
      if (before !== undefined && !after) throw new ApiError("not_found", `no run ${before}`);
      const filter = { ...rest, ...(since ? { since: new Date(since).toISOString() } : {}) };
      const [records, total] = await Promise.all([
        repos.runs.list({ ...filter, limit: limit + 1, ...(after ? { before: { createdAt: after.createdAt, id: after.id } } : {}) }),
        repos.runs.count(filter),
      ]);
      const page = records.slice(0, limit);
      return { runs: page.map(toRun), next: records.length > limit ? (page.at(-1)?.id ?? null) : null, total };
    },
    summary: () => repos.runs.summary(),
    log,
    filePath: async (id: string, name: string) => {
      await requireRun(id);
      return folder(id).path(name);
    },
    schedule,
    recover,
    purge,
    detachAll,
    drain,
  };
}
export type RunsService = ReturnType<typeof runsService>;

/** A masker for when nobody knows what to look for: only the shape is left. */
const hideEverything: Masker = Object.assign(
  <T>(value: T): T => {
    if (typeof value === "string" || typeof value === "number") return HIDDEN as T;
    if (Array.isArray(value)) return value.map((v) => hideEverything(v)) as T;
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(Object.values(value).map((v, i) => [`${HIDDEN} ${i}`, hideEverything(v)])) as T;
  },
  { empty: false },
);

async function waitUntil(done: () => boolean, ms: number): Promise<void> {
  const until = Date.now() + ms;
  while (!done() && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
}
