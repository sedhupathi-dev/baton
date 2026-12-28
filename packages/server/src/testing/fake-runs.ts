import type { AutomationInfo } from "@baton/shared";
import type { RunProcess, RunProcessHandlers, RunProcessLauncher } from "../runs/processes.ts";
import type { FromRunner, ToRunner } from "../runs/protocol.ts";

export type FakeRun = {
  sent: ToRunner[];
  killed: boolean;
  detached: boolean;
  /** Pretends the run process sent this (handled in order, like real IPC). */
  emit: (message: FromRunner) => void;
  exit: (code: number | null) => void;
  /** A line the process printed. */
  output: (stream: "stdout" | "stderr", line: string) => void;
};

/** Run processes for tests: nothing is forked; a test plays the run process's part. */
export function fakeRunProcesses() {
  const infos = new Map<string, AutomationInfo | Error>();
  const runs: FakeRun[] = [];
  const launcher: RunProcessLauncher = {
    start(handlers: RunProcessHandlers): RunProcess {
      const run: FakeRun = {
        sent: [],
        killed: false,
        detached: false,
        emit: (m) => handlers.onMessage(m),
        exit: (code) => handlers.onExit(code),
        output: (stream, line) => handlers.onOutput(stream, line),
      };
      runs.push(run);
      return {
        pid: 4000 + runs.length,
        send: (m) => {
          run.sent.push(m);
        },
        kill: () => {
          run.killed = true;
          handlers.onExit(null);
        },
        detach: () => {
          run.detached = true;
        },
      };
    },
    async describe(path) {
      const info = infos.get(path);
      if (!info) throw new Error(`no automation in ${path}`);
      if (info instanceof Error) throw info;
      return info;
    },
  };
  return { launcher, infos, runs };
}

export const sampleInfo = (name: string): AutomationInfo => ({
  name,
  describe: "a test automation",
  sites: ["app.example.com"],
  start: "open",
  steps: [
    { name: "open", describe: null, once: false },
    { name: "submit", describe: "Submit it", once: true },
  ],
  items: false,
  actions: [{ name: "discard-draft", describe: "Discard the open draft" }],
  hooks: [],
  screens: [],
  pace: "normal",
  networkRetry: true,
  inputSchema: { type: "object" },
});
