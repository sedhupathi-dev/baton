import { join } from "node:path";
import { ApiError, type PageCommand, type PageResult, type SinglePageCommand } from "@baton/shared";
import type { Clock } from "../clock.ts";
import type { HomePaths } from "../config/home.ts";
import { keyedLock } from "../lock.ts";
import type { RunRecord } from "../store/repos/index.ts";
import { runFolder } from "./files.ts";
import type { RunProcess, RunProcessLauncher } from "./processes.ts";
import type { FromRunner } from "./protocol.ts";

/** A single page command (including `eval` and actions) gets this long before its process is killed. */
export const DEFAULT_PAGE_TIMEOUT_MS = 120_000;
/** An idle page-tool process closes itself after this long without a command. */
export const DEFAULT_PAGE_IDLE_MS = 5 * 60_000;
/** How long `close()` waits for a page-tool process to exit on `stop` before killing it. */
export const DEFAULT_PAGE_CLOSE_GRACE_MS = 2_000;

export type PageToolsDeps = {
  processes: RunProcessLauncher;
  paths: Pick<HomePaths, "runDir" | "downloadDir">;
  clock: Clock;
  /** Takes the browser's download folder back for baton's connection after a tool process exits. */
  claimDownloads: (run: Pick<RunRecord, "profileId" | "profile">) => Promise<void>;
  /** Answers `ctx.secret(name)` calls from takeover actions in the page-tool process. */
  getSecret?: (
    run: Pick<RunRecord, "id" | "profile">,
    name: string,
    by: string,
  ) => Promise<{ ok: true; value: string } | { ok: false; error: string }>;
  /** The run's input with its sensitive parts opened, for actions. Throws when they can't be. */
  openInput: (run: Pick<RunRecord, "id" | "input">) => Promise<unknown>;
  /** Takes stored secrets out of a message before it's written. */
  scrub: (run: Pick<RunRecord, "id" | "profile" | "input">, m: FromRunner) => Promise<FromRunner>;
  /** Keeps the values a run was given while its process lives; returns the release. */
  holdSecrets: (runId: string) => () => void;
  timeoutMs?: number | undefined;
  idleMs?: number | undefined;
  closeGraceMs?: number | undefined;
};

type ActiveCommand = {
  id: string;
  settle: (outcome: { ok: true; result: PageResult } | { ok: false; error: ApiError }) => void;
  queueWrite: (write: () => Promise<void>) => void;
  writes: () => Promise<void>;
  writeError: () => unknown;
};

type Session = {
  runId: string;
  profile: string;
  profileId: string;
  claimId: string;
  holderName: string;
  port: number;
  targetId: string;
  process: RunProcess;
  exited: Promise<void>;
  resolveExited: () => void;
  closing: boolean;
  exitedFlag: boolean;
  /** True once an `action` command has loaded the automation file in this process (a later `action` starts fresh). */
  loadedAutomation: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
  graceTimer: ReturnType<typeof setTimeout> | null;
  active: ActiveCommand | null;
};

export type ResolvedFillSecret = {
  value: string;
  sites: string[];
  /** Called once the page process reports the `fillSecret` command succeeded. */
  onUsed: () => Promise<void>;
};

export type PageRunRequest = {
  run: RunRecord;
  claimId: string;
  port: number;
  targetId: string;
  /** The browser goes through a proxy. */
  proxied?: boolean;
  command: PageCommand;
  /** Agent token limit: enforce http(s)/about:blank tab restriction in the page tool. */
  httpOnly?: boolean | undefined;
  /** Asked before every command: agent token on a profile with stored secrets, so refuse what could reveal a value piece by piece. */
  noReadBack?: (() => Promise<boolean>) | undefined;
  /** What a picture has to cover, asked right before each `screenshot` command. */
  cover?: (() => Promise<{ selectors: string[]; values: string[] }>) | undefined;
  /** Resolves a secret for the run's profile right before sending a `fillSecret` command. */
  resolveSecret?: ((secretName: string) => Promise<ResolvedFillSecret>) | undefined;
  /**
   * Runs inside the per-run queue right before using or starting a process (under `runs/service.ts`'s `exclusive`
   * lock so a concurrent `resume` cannot miss a newly-started process).
   */
  prepare: (start: () => void) => Promise<void>;
};

/**
 * Manages one kept page-tool process per active claim on a waiting run. Commands on one run go one at a time;
 * the process stays open across commands until the claim ends, the run resumes/parks/stops, its browser or tab
 * closes, the server stops, or it has been idle for 5 minutes.
 */
export function pageTools(deps: PageToolsDeps) {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_PAGE_TIMEOUT_MS;
  const idleMs = deps.idleMs ?? DEFAULT_PAGE_IDLE_MS;
  const closeGraceMs = deps.closeGraceMs ?? DEFAULT_PAGE_CLOSE_GRACE_MS;

  const queues = keyedLock();
  const sessions = new Map<string, Session>();
  /** Every live (not-yet-exited) page-tool session, including ones currently closing, so `detachAll` kills them all. */
  const allSessions = new Set<Session>();
  /** Every session for a run that is currently closing and hasn't exited yet (so `close()` always waits for all). */
  const closing = new Map<string, Set<Promise<void>>>();
  let nextCmdId = 0;

  const trackClosing = (session: Session) => {
    let set = closing.get(session.runId);
    if (!set) {
      set = new Set();
      closing.set(session.runId, set);
    }
    set.add(session.exited);
    void session.exited.finally(() => {
      set.delete(session.exited);
      if (set.size === 0) closing.delete(session.runId);
    });
  };

  function clearTimers(session: Session) {
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
    if (session.graceTimer) {
      clearTimeout(session.graceTimer);
      session.graceTimer = null;
    }
  }

  function armIdle(session: Session) {
    if (session.closing || session.exitedFlag) return;
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => {
      session.idleTimer = null;
      void closeSession(session);
    }, idleMs);
    session.idleTimer.unref();
  }

  function closeSession(session: Session, { immediate = false }: { immediate?: boolean } = {}): Promise<void> {
    if (sessions.get(session.runId) === session) sessions.delete(session.runId);
    if (session.exitedFlag) return session.exited;
    trackClosing(session);
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
    if (immediate) {
      session.closing = true;
      if (session.graceTimer) {
        clearTimeout(session.graceTimer);
        session.graceTimer = null;
      }
      session.process.kill();
      return session.exited;
    }
    if (!session.closing) {
      session.closing = true;
      session.process.send({ type: "stop" });
      session.graceTimer = setTimeout(() => {
        session.graceTimer = null;
        if (!session.exitedFlag) session.process.kill();
      }, closeGraceMs);
      session.graceTimer.unref();
    }
    return session.exited;
  }

  function saveFailedError(writeError: unknown): ApiError {
    return new ApiError(
      "internal",
      `the page command's file couldn't be saved: ${writeError instanceof Error ? writeError.message : String(writeError)}`,
    );
  }

  function startSession(run: RunRecord, input: unknown, claimId: string, port: number, targetId: string, proxied = false): Session {
    const dir = runFolder(deps.paths.runDir(run.id));
    let resolveExited!: () => void;
    const exited = new Promise<void>((r) => {
      resolveExited = r;
    });
    const session: Session = {
      runId: run.id,
      profile: run.profile,
      profileId: run.profileId,
      claimId,
      holderName: run.controller?.name ?? "holder",
      port,
      targetId,
      process: null as unknown as RunProcess,
      exited,
      resolveExited,
      closing: false,
      exitedFlag: false,
      loadedAutomation: false,
      idleTimer: null,
      graceTimer: null,
      active: null,
    };

    /** Every write this process asked for, so its values are kept until the last one is masked. */
    let written = Promise.resolve();
    const releaseSecrets = deps.holdSecrets(run.id);
    const write = (active: ActiveCommand, m: FromRunner) => {
      active.queueWrite(async () => {
        const clean = await deps.scrub(run, m);
        if (clean.type === "file") await dir.write(clean.name, clean.data);
        else if (clean.type === "log") await dir.appendLog(clean.line);
      });
      written = active.writes();
    };

    const handleMessage = (m: FromRunner) => {
      if (m.type === "secret_get") {
        if (!deps.getSecret) {
          session.process.send({ type: "secret_value", id: m.id, ok: false, error: `secret "${m.name}" is not available` });
          return;
        }
        void deps
          .getSecret({ id: session.runId, profile: session.profile }, m.name, session.holderName)
          .then((res) => {
            if (!session.exitedFlag) {
              session.process.send(
                res.ok
                  ? { type: "secret_value", id: m.id, ok: true, value: res.value }
                  : { type: "secret_value", id: m.id, ok: false, error: res.error },
              );
            }
          })
          .catch((e: unknown) => {
            if (!session.exitedFlag) {
              session.process.send({
                type: "secret_value",
                id: m.id,
                ok: false,
                error: `secret "${m.name}": ${e instanceof Error ? e.message : String(e)}`,
              });
            }
          });
        return;
      }
      const active = session.active;
      if (!active) return;
      if (m.type === "file" || m.type === "log") write(active, m);
      else if (m.type === "tool_done" && m.id === active.id) {
        if (m.closing) void closeSession(session);
        void active.writes().then(() => {
          const err = active.writeError();
          if (err) active.settle({ ok: false, error: saveFailedError(err) });
          else
            active.settle({
              ok: true,
              result: { ...m.result, file: m.result.file ? { name: m.result.file, path: join(dir.dir, m.result.file) } : null },
            });
        });
      } else if (m.type === "tool_failed" && m.id === active.id) {
        if (m.closing) void closeSession(session);
        void active.writes().then(() => {
          active.settle({ ok: false, error: new ApiError(m.code ?? "page_failed", m.error) });
        });
      }
    };

    session.process = deps.processes.start({
      onMessage: handleMessage,
      onOutput: () => {},
      onExit: (code) => {
        session.exitedFlag = true;
        session.closing = true;
        allSessions.delete(session);
        clearTimers(session);
        void written.then(releaseSecrets);
        if (sessions.get(run.id) === session) sessions.delete(run.id);
        const active = session.active;
        if (active) {
          void active.writes().then(() => {
            const err = active.writeError();
            if (err) active.settle({ ok: false, error: saveFailedError(err) });
            else
              active.settle({
                ok: false,
                error: new ApiError("internal", `the page command's process ended (exit code ${code ?? "none"})`),
              });
          });
        }
        // Its connection closing may have reset the browser's download folder: take it back before signaling exit.
        void deps
          .claimDownloads({ profileId: session.profileId, profile: session.profile })
          .catch(() => {})
          .finally(() => session.resolveExited());
      },
    });

    sessions.set(run.id, session);
    allSessions.add(session);
    session.process.send({
      type: "tool_open",
      runId: run.id,
      profile: run.profile,
      automationPath: run.automationPath,
      cdpPort: port,
      proxied,
      downloadsDir: deps.paths.downloadDir(run.profileId),
      targetId,
      input,
      state: run.state,
      itemIndex: run.position?.itemIndex ?? 0,
    });
    return session;
  }

  function sendCommand(
    session: Session,
    command: SinglePageCommand,
    limitMs: number,
    limits: { httpOnly?: boolean | undefined; noReadBack: boolean },
    secretPayload?: { value: string; sites: string[] },
    cover?: { selectors: string[]; values: string[] },
  ): Promise<{ result: PageResult; cmdId: string; session: Session }> {
    const id = `cmd_${++nextCmdId}`;
    // Agent tokens may download `agent-*.png`, whose picture covers every value of the profile.
    const fileName = `${limits.httpOnly ? "agent" : "takeover"}-${deps.clock.now().getTime()}.png`;
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      let writes = Promise.resolve();
      let writeError: unknown = null;
      const timer = setTimeout(
        () => {
          active.settle({ ok: false, error: new ApiError("page_failed", `the page command took longer than ${timeoutMs / 1000} s`) });
          void closeSession(session, { immediate: true });
        },
        Math.max(1, limitMs),
      );
      timer.unref();

      const active: ActiveCommand = {
        id,
        queueWrite: (write) => {
          writes = writes.then(write).catch((e: unknown) => {
            writeError ??= e;
          });
        },
        writes: () => writes,
        writeError: () => writeError,
        settle: (outcome) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (session.active === active) session.active = null;
          if (!session.closing && !session.exitedFlag) armIdle(session);
          if (outcome.ok) resolve({ result: outcome.result, cmdId: id, session });
          else reject(outcome.error);
        },
      };

      session.active = active;
      session.process.send({
        type: "tool",
        id,
        command,
        fileName,
        ...(limits.httpOnly ? { httpOnly: true } : {}),
        ...(limits.noReadBack ? { noReadBack: true } : {}),
        ...(secretPayload ? { secretPayload } : {}),
        ...(cover ? { cover } : {}),
      });
    });
  }

  function ackSnapshot(session: Session, cmdId: string): void {
    if (!session.closing && !session.exitedFlag) {
      session.process.send({ type: "tool_ack", id: cmdId });
    }
  }

  /** Starts (or reuses) the kept session and sends one single command under `req.prepare`. */
  async function runSingle(
    req: PageRunRequest,
    command: SinglePageCommand,
    limitMs: number,
  ): Promise<{ result: PageResult; cmdId: string; session: Session }> {
    let resolvedSecret: ResolvedFillSecret | undefined;
    if (command.kind === "fillSecret") {
      if (!req.resolveSecret) throw new ApiError("internal", "secrets are not configured for page commands");
      resolvedSecret = await req.resolveSecret(command.secret);
    }
    const noReadBack = (await req.noReadBack?.()) ?? false;
    const cover = command.kind === "screenshot" ? await req.cover?.() : undefined;
    // Before there's a process: an input that can't be opened starts nothing.
    const input = await deps.openInput(req.run);
    let resultPromise!: Promise<{ result: PageResult; cmdId: string; session: Session }>;
    await req.prepare(() => {
      const current = sessions.get(req.run.id);
      const session =
        current && !current.closing && !current.exitedFlag
          ? current
          : startSession(req.run, input, req.claimId, req.port, req.targetId, req.proxied);
      if (command.kind === "action") session.loadedAutomation = true;
      resultPromise = sendCommand(
        session,
        command,
        limitMs,
        { httpOnly: req.httpOnly, noReadBack },
        resolvedSecret ? { value: resolvedSecret.value, sites: resolvedSecret.sites } : undefined,
        cover,
      );
    });
    const out = await resultPromise;
    if (resolvedSecret) await resolvedSecret.onUsed();
    return out;
  }

  /** Runs a batch of 1..20 commands in order on the kept session, re-checking control before each command. */
  async function runBatch(req: PageRunRequest, commands: Extract<PageCommand, { kind: "batch" }>["commands"]): Promise<PageResult> {
    const deadline = Date.now() + timeoutMs;
    let done = 0;
    let lastUrl = "";
    let lastTitle = "";
    let lastSnapshot: string | null = null;
    let lastSnapshotAck: { session: Session; cmdId: string } | null = null;
    let lastFile: PageResult["file"] = null;
    let lastCovered: PageResult["covered"];

    for (let i = 0; i < commands.length; i++) {
      const sub = commands[i];
      if (!sub) break;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const current = sessions.get(req.run.id);
        if (current) void closeSession(current, { immediate: true });
        if (lastSnapshotAck) ackSnapshot(lastSnapshotAck.session, lastSnapshotAck.cmdId);
        return {
          url: lastUrl,
          title: lastTitle,
          text: lastSnapshot,
          file: lastFile,
          ...(lastCovered ? { covered: lastCovered } : {}),
          batch: { done, failed: { index: i, error: `the page command took longer than ${timeoutMs / 1000} s` } },
        };
      }
      try {
        const { result: res, cmdId, session } = await runSingle(req, sub, remaining);
        done++;
        lastUrl = res.url;
        lastTitle = res.title;
        if (sub.kind === "snapshot") {
          lastSnapshot = res.text;
          lastSnapshotAck = { session, cmdId };
        }
        if (res.file) {
          lastFile = res.file;
          lastCovered = res.covered;
        }
      } catch (e) {
        // Policy refusals abort immediately (never leak a disallowed tab); control lost on the first command rejects with conflict.
        if (e instanceof ApiError && (e.code === "forbidden" || (i === 0 && e.code === "conflict"))) {
          throw e;
        }
        const error = e instanceof Error ? e.message : String(e);
        if (lastSnapshotAck) ackSnapshot(lastSnapshotAck.session, lastSnapshotAck.cmdId);
        return {
          url: lastUrl,
          title: lastTitle,
          text: lastSnapshot,
          file: lastFile,
          ...(lastCovered ? { covered: lastCovered } : {}),
          batch: { done, failed: { index: i, error } },
        };
      }
    }

    if (lastSnapshotAck) ackSnapshot(lastSnapshotAck.session, lastSnapshotAck.cmdId);
    return {
      url: lastUrl,
      title: lastTitle,
      text: lastSnapshot,
      file: lastFile,
      ...(lastCovered ? { covered: lastCovered } : {}),
      batch: { done, failed: null },
    };
  }

  /** Runs one page command (or batch), queued per run, reusing the claim's kept process when possible. */
  function run(req: PageRunRequest): Promise<PageResult> {
    return queues(req.run.id, async () => {
      // If an older session exists for a different claim/port/tab — or for an `action` when this process already
      // loaded the automation file (so edits to the automation take effect) — wait for it to finish closing first.
      const existing = sessions.get(req.run.id);
      if (
        existing &&
        (existing.claimId !== req.claimId ||
          existing.port !== req.port ||
          existing.targetId !== req.targetId ||
          (req.command.kind === "action" && existing.loadedAutomation))
      ) {
        await closeSession(existing);
      }
      // Also wait for any already-closing session for this run to finish exiting so we don't overlap connections.
      const pending = closing.get(req.run.id);
      if (pending) await Promise.all([...pending]);

      if (req.command.kind === "batch") return runBatch(req, req.command.commands);
      const { result, cmdId, session } = await runSingle(req, req.command, timeoutMs);
      if (req.command.kind === "snapshot") ackSnapshot(session, cmdId);
      return result;
    });
  }

  /** Closes the run's page-tool process (if any) and waits until it has exited (killing after `closeGraceMs`). */
  async function close(runId: string): Promise<void> {
    const active = sessions.get(runId);
    if (active) void closeSession(active);
    const pending = closing.get(runId);
    if (pending) await Promise.all([...pending]);
  }

  /** Closes every page-tool process for a profile whose browser ended. */
  async function closeByProfile(profileName: string): Promise<void> {
    const targets: Promise<void>[] = [];
    for (const session of [...sessions.values()]) {
      if (session.profile === profileName) targets.push(closeSession(session));
    }
    await Promise.all(targets);
  }

  /** On server stop: kills every kept or closing page-tool process and clears all timers so nothing is left behind. */
  function detachAll(): void {
    for (const session of [...allSessions]) {
      clearTimers(session);
      session.closing = true;
      if (sessions.get(session.runId) === session) sessions.delete(session.runId);
      session.process.kill();
    }
    allSessions.clear();
  }

  return { run, close, closeByProfile, detachAll };
}
export type PageTools = ReturnType<typeof pageTools>;
