import { fork } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { AutomationInfo } from "@baton/shared";
import { onExitAfterMessages } from "./child-exit.ts";
import { FromRunner, type ToRunner } from "./protocol.ts";

export type RunProcess = {
  readonly pid: number | null;
  send: (message: ToRunner) => void;
  kill: () => void;
  /** Closes the IPC channel; the process then exits by itself. */
  detach: () => void;
};

export type RunProcessHandlers = {
  onMessage: (message: FromRunner) => void;
  /** Lines the automation printed itself (console.log, warnings). */
  onOutput: (stream: "stdout" | "stderr", line: string) => void;
  onExit: (code: number | null) => void;
};

/** Starts run processes. The real one forks runner/main.ts; tests use a fake. */
export type RunProcessLauncher = {
  start: (handlers: RunProcessHandlers) => RunProcess;
  /** Reads an automation file in a short-lived process. */
  describe: (path: string) => Promise<AutomationInfo>;
};

const RUNNER_MAIN = fileURLToPath(new URL("./runner/main.ts", import.meta.url));
const DESCRIBE_TIMEOUT_MS = 30_000;

/** One forked Node process per run, with a typed IPC channel (structured clone, so files go as bytes). */
export const forkRunProcesses: RunProcessLauncher = {
  start({ onMessage, onOutput, onExit }) {
    const child = fork(RUNNER_MAIN, [], { serialization: "advanced", stdio: ["ignore", "pipe", "pipe", "ipc"] });
    child.on("message", (raw) => {
      const parsed = FromRunner.safeParse(raw);
      if (parsed.success) onMessage(parsed.data);
      else onOutput("stderr", `baton: unreadable message from the run process: ${parsed.error.message}`);
    });
    for (const stream of ["stdout", "stderr"] as const) {
      const source = child[stream];
      if (source) createInterface({ input: source }).on("line", (line) => onOutput(stream, line));
    }
    child.on("error", (e) => onOutput("stderr", `baton: run process error: ${e.message}`));
    onExitAfterMessages(child, onExit);
    return {
      pid: child.pid ?? null,
      send: (message) => {
        if (child.connected) child.send(message);
      },
      kill: () => void child.kill("SIGKILL"),
      detach: () => {
        if (child.connected) child.disconnect();
      },
    };
  },

  describe(path) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const output: string[] = [];
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      const proc = forkRunProcesses.start({
        onMessage: (m) => {
          if (m.type === "described") done(() => resolve(m.info));
          else if (m.type === "describe_failed") done(() => reject(new Error(m.error)));
        },
        onOutput: (_stream, line) => output.push(line),
        onExit: (code) =>
          done(() =>
            reject(
              new Error(
                code === 0
                  ? `reading the file ended without an answer: ${output.slice(-5).join(" / ")}`
                  : `reading the file ended (exit code ${code}): ${output.slice(-5).join(" / ")}`,
              ),
            ),
          ),
      });
      const timer = setTimeout(
        () =>
          done(() => {
            proc.kill();
            reject(new Error(`reading the file took longer than ${DESCRIBE_TIMEOUT_MS / 1000} s`));
          }),
        DESCRIBE_TIMEOUT_MS,
      );
      proc.send({ type: "describe", path });
    });
  },
};
