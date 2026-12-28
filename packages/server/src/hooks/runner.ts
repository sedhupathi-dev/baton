import { spawn } from "node:child_process";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type Event, HookEvent, type HookSpec } from "@baton/shared";
import type { EventBus } from "../events/bus.ts";
import type { Repos } from "../store/repos/index.ts";
import { posixShell, type Shell } from "./shell.ts";

/** A command hook may run this long (an agent fixing a takeover takes a while), then it's stopped. */
const COMMAND_TIMEOUT_MS = 2 * 60 * 60_000;
const WEBHOOK_TIMEOUT_MS = 10_000;
const WEBHOOK_RETRIES_MS = [1_000, 5_000, 25_000];

export type HookRunnerDeps = {
  repos: Pick<Repos, "hooks" | "runs" | "automations">;
  events: EventBus;
  home: string;
  runDir: (runId: string) => string;
  fetch?: typeof globalThis.fetch;
  onError: (context: string, error: unknown) => void;
  /** Waits between webhook retries; tests pass a fast one. */
  sleep?: (ms: number) => Promise<void>;
  /** Turns a command string into a program and its arguments; default: `sh -c`. */
  shell?: Shell;
};

type Matched = { spec: HookSpec; cwd: string; origin: "global" | "automation" | "run" };

/**
 * Runs hooks on events: the global ones (settings), the run's automation's (its file), and the run's own. Each
 * runs on its own; a failing or slow hook never holds up baton or the others. Output goes to the run's
 * `hooks.log` (or `BATON_HOME/hooks.log` for events that aren't about a run).
 */
export function hookRunner(deps: HookRunnerDeps) {
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref()));
  const shell = deps.shell ?? posixShell;
  const running = new Set<ReturnType<typeof spawn>>();
  const stopping = new AbortController();
  const stopped = new Promise<void>((resolve) => stopping.signal.addEventListener("abort", () => resolve(), { once: true }));
  /** What `stop` waits for: finding an event's hooks, and webhook calls. Not commands: those go on by themselves. */
  const pending = new Set<Promise<void>>();
  function track(work: Promise<void>, context: string): void {
    const settled = work.catch((e: unknown) => deps.onError(context, e)).finally(() => pending.delete(settled));
    pending.add(settled);
  }

  async function hooksFor(event: Event): Promise<Matched[]> {
    const type = HookEvent.safeParse(event.type);
    if (!type.success) return [];
    const matches = (spec: HookSpec) => spec.on.includes(type.data);
    const out: Matched[] = [];
    const run = event.type.startsWith("run.") && event.subject ? await deps.repos.runs.get(event.subject) : undefined;
    if (!run?.hooks?.noDefaults) {
      for (const h of await deps.repos.hooks.list()) if (matches(h.spec)) out.push({ spec: h.spec, cwd: deps.home, origin: "global" });
      if (run) {
        const automation = await deps.repos.automations.get(run.automation);
        for (const spec of automation?.info?.hooks ?? [])
          if (matches(spec)) out.push({ spec, cwd: dirname(automation?.path ?? run.automationPath), origin: "automation" });
      }
    }
    for (const spec of run?.hooks?.list ?? []) if (matches(spec)) out.push({ spec, cwd: deps.home, origin: "run" });
    return out;
  }

  async function log(event: Event, line: string): Promise<void> {
    const file =
      event.type.startsWith("run.") && event.subject ? join(deps.runDir(event.subject), "hooks.log") : join(deps.home, "hooks.log");
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await appendFile(file, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
  }

  function runCommand(event: Event, hook: Matched, command: string): Promise<void> {
    return new Promise((resolve) => {
      const { file, args } = shell(command);
      const child = spawn(file, args, {
        cwd: hook.cwd,
        env: {
          ...process.env,
          BATON_HOME: deps.home,
          BATON_EVENT: event.type,
          ...(event.type.startsWith("run.") && event.subject ? { BATON_RUN_ID: event.subject } : {}),
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      running.add(child);
      const prefix = `[${hook.origin} ${event.type}]`;
      const write = (chunk: Buffer) => {
        for (const line of chunk.toString().split("\n")) if (line) void log(event, `${prefix} ${line}`).catch(() => {});
      };
      child.stdout?.on("data", write);
      child.stderr?.on("data", write);
      child.stdin?.on("error", (e: NodeJS.ErrnoException) => {
        if (e.code === "EPIPE" || e.code === "ECONNRESET" || e.code === "ERR_STREAM_DESTROYED") return;
        void log(event, `${prefix} could not send the event: ${e.message}`).catch(() => {});
      });
      child.stdin?.end(`${JSON.stringify(event)}\n`);
      const timer = setTimeout(() => child.kill("SIGTERM"), COMMAND_TIMEOUT_MS);
      timer.unref();
      void log(event, `${prefix} $ ${command}`).catch(() => {});
      child.on("error", (e) => void log(event, `${prefix} could not start: ${e.message}`).catch(() => {}));
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        running.delete(child);
        void log(event, `${prefix} ended (${signal ?? `exit code ${code}`})`).catch(() => {});
        resolve();
      });
    });
  }

  async function postWebhook(event: Event, hook: Matched, url: string): Promise<void> {
    const prefix = `[${hook.origin} ${event.type}]`;
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetchFn(url, {
          method: "POST",
          headers: { "content-type": "application/json", "user-agent": "baton-hooks" },
          body: JSON.stringify(event),
          signal: AbortSignal.any([AbortSignal.timeout(WEBHOOK_TIMEOUT_MS), stopping.signal]),
        });
        if (res.ok) {
          await log(event, `${prefix} POST ${url}: ${res.status}`);
          return;
        }
        throw new Error(`answered ${res.status}`);
      } catch (e) {
        const wait = WEBHOOK_RETRIES_MS[attempt];
        if (!stopping.signal.aborted) {
          await log(event, `${prefix} POST ${url} failed: ${(e as Error).message}${wait ? "; retrying" : "; giving up"}`);
          if (wait === undefined) return;
          await Promise.race([sleep(wait), stopped]);
        }
        if (stopping.signal.aborted) {
          await log(event, `${prefix} POST ${url}: not delivered, because baton stopped`);
          return;
        }
      }
    }
  }

  async function fire(event: Event): Promise<void> {
    for (const hook of await hooksFor(event)) {
      const context = `running a hook for ${event.type}`;
      if (hook.spec.command) void runCommand(event, hook, hook.spec.command).catch((e: unknown) => deps.onError(context, e));
      else track(postWebhook(event, hook, hook.spec.webhook ?? ""), context);
    }
  }

  const unsubscribe = deps.events.subscribe((event) => track(fire(event), "finding hooks"));

  return {
    /** For tests: resolves once the hooks of this event have been started. */
    fire,
    /**
     * Stops starting hooks and gives up webhook calls under way, which their log says; resolves once that's written.
     * Running commands go on (an agent mid-takeover outlives a server restart).
     */
    async stop(): Promise<void> {
      unsubscribe();
      stopping.abort();
      while (pending.size > 0) await Promise.all(pending);
    },
    /** How many command hooks are running now. */
    running: () => running.size,
  };
}
export type HookRunner = ReturnType<typeof hookRunner>;
