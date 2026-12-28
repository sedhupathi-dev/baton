/**
 * Runs every check for one worktree in three stages. Fast checks run side by side first, then the unit tests, then
 * each browser test file in its own process, a few at a time (one at a time with `--serial`). Every test process writes a JSON report
 * so skipped tests and missing reports fail the command.
 *
 *   pnpm verify [--serial]
 */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { problemWith, readReport, type TestCounts } from "./verify-report.ts";

const ROOT = resolve(import.meta.dirname, "..");
const serial = process.argv.includes("--serial");
/** Browser test files at the same time. All at once, they slow each other down until waits run out of time. */
const BROWSER_FILES_AT_ONCE = 6;

type Outcome = {
  name: string;
  status: "passed" | "failed" | "left out";
  seconds: number;
  output: string;
  reason?: string;
  counts?: TestCounts;
};

type Step = {
  name: string;
  command: string;
  args: string[];
  secretScan?: boolean;
  reportFile?: string;
};

type ProcessResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  output: string;
  spawnError?: NodeJS.ErrnoException;
};

const active = new Set<ChildProcess>();
let interrupted = false;
let signalSent = false;

function signalChildren(signal: NodeJS.Signals) {
  for (const child of active) {
    const pid = child.pid;
    if (!pid) continue;
    try {
      if (process.platform === "win32") child.kill(signal);
      else process.kill(-pid, signal);
    } catch {
      try {
        child.kill(signal);
      } catch {}
    }
  }
}

function stopOnSignal() {
  interrupted = true;
  if (signalSent) {
    signalChildren("SIGKILL");
    return;
  }
  signalSent = true;
  signalChildren("SIGTERM");
  const timer = setTimeout(() => signalChildren("SIGKILL"), 3000);
  timer.unref();
}

process.on("SIGINT", stopOnSignal);
process.on("SIGTERM", stopOnSignal);

function runProcess(step: Step): Promise<ProcessResult> {
  return new Promise((resolvePromise) => {
    const chunks: Buffer[] = [];
    let spawnError: NodeJS.ErrnoException | undefined;
    let done = false;
    let child: ChildProcess;
    try {
      child = spawn(step.command, step.args, {
        cwd: ROOT,
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      resolvePromise({ code: null, signal: null, output: "", spawnError: err });
      return;
    }
    active.add(child);
    child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => chunks.push(chunk));
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (done) return;
      done = true;
      active.delete(child);
      const result: ProcessResult = { code, signal, output: Buffer.concat(chunks).toString("utf8") };
      if (spawnError) result.spawnError = spawnError;
      resolvePromise(result);
    };
    child.once("error", (error) => {
      spawnError = error as NodeJS.ErrnoException;
      finish(null, null);
    });
    child.once("close", (code, signal) => finish(code, signal));
  });
}

function exitText(proc: ProcessResult): string {
  if (proc.signal) return `killed by ${proc.signal}`;
  return `exit code ${proc.code ?? "unknown"}`;
}

function reportArgs(file: string): string[] {
  return ["--reporter=default", "--reporter=json", `--outputFile.json=${file}`];
}

function printOutput(name: string, output: string) {
  console.log(`--- ${name} output ---`);
  if (output) {
    process.stdout.write(output);
    if (!output.endsWith("\n")) process.stdout.write("\n");
  }
  console.log(`--- end ${name} output ---`);
}

async function testOutcome(step: Step, proc: ProcessResult, seconds: number): Promise<Outcome> {
  const base = { name: step.name, seconds, output: proc.output };
  const reportFile = step.reportFile ?? "";
  let text: string;
  try {
    text = await readFile(reportFile, "utf8");
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    const reason =
      err.code === "ENOENT"
        ? `test process exited (${exitText(proc)}) before writing a report`
        : `could not read the test report: ${err.message}`;
    return { ...base, status: "failed", reason };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ...base, status: "failed", reason: "the test report isn't valid JSON" };
  }
  let counts: TestCounts;
  try {
    counts = readReport(json);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ...base, status: "failed", reason: `the test report isn't valid: ${detail}` };
  }
  const problem = problemWith(counts);
  if (problem) {
    const reason = proc.code !== 0 || proc.signal ? `${problem} (${exitText(proc)})` : problem;
    return { ...base, status: "failed", reason, counts };
  }
  if (proc.code !== 0 || proc.signal) return { ...base, status: "failed", reason: exitText(proc), counts };
  return { ...base, status: "passed", counts };
}

async function runStep(step: Step): Promise<Outcome> {
  const started = performance.now();
  console.log(`${step.name}: start`);
  const proc = await runProcess(step);
  const seconds = (performance.now() - started) / 1000;
  let outcome: Outcome;
  if (proc.spawnError) {
    if (step.secretScan && proc.spawnError.code === "ENOENT") {
      outcome = {
        name: step.name,
        status: "left out",
        seconds,
        output: proc.output,
        reason: "gitleaks not found on PATH",
      };
    } else {
      const reason =
        proc.spawnError.code === "ENOENT"
          ? `command not found: ${step.command}`
          : `could not start ${step.command}: ${proc.spawnError.message}`;
      outcome = { name: step.name, status: "failed", seconds, output: proc.output, reason };
    }
  } else if (step.reportFile !== undefined) {
    outcome = await testOutcome(step, proc, seconds);
  } else if (proc.code !== 0 || proc.signal) {
    outcome = { name: step.name, status: "failed", seconds, output: proc.output, reason: exitText(proc) };
  } else {
    outcome = { name: step.name, status: "passed", seconds, output: proc.output };
  }
  const counts = outcome.counts
    ? `, ${outcome.counts.passed} passed, ${outcome.counts.failed} failed, ${outcome.counts.skipped} skipped`
    : "";
  const reason = outcome.reason ? `, ${outcome.reason}` : "";
  console.log(`${step.name}: ${outcome.status} (${seconds.toFixed(1)}s${counts}${reason})`);
  if (outcome.status === "failed") printOutput(step.name, outcome.output);
  return outcome;
}

/** Runs the steps in order, at most `atOnce` at the same time. */
async function runStage(steps: Step[], atOnce = steps.length): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  const waiting = steps.entries();
  const worker = async () => {
    for (const [index, step] of waiting) {
      if (interrupted) return;
      outcomes[index] = await runStep(step);
    }
  };
  await Promise.all(Array.from({ length: Math.min(atOnce, steps.length) }, worker));
  return outcomes.filter((o) => o !== undefined);
}

/** The biggest files first: they take the longest, so none of them is left running alone at the end. */
async function browserTestFiles(): Promise<string[]> {
  const files = (await readdir(join(ROOT, "tests/e2e"), { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.ts"))
    .map((entry) => `tests/e2e/${entry.name}`);
  const sized = await Promise.all(
    ["tests/cli.test.ts", ...files].map(async (file) => ({ file, size: (await stat(join(ROOT, file))).size })),
  );
  return sized.sort((a, b) => b.size - a.size).map(({ file }) => file);
}

function stepName(file: string): string {
  if (file === "tests/cli.test.ts") return "cli";
  return basename(file).replace(/\.test\.ts$/, "");
}

function printTable(outcomes: Outcome[]) {
  const width = Math.max(4, ...outcomes.map((o) => o.name.length));
  console.log("");
  console.log(`${"step".padEnd(width)}  ${"result".padEnd(8)}  seconds`);
  console.log(`${"-".repeat(width)}  ${"-".repeat(8)}  -------`);
  for (const o of outcomes) console.log(`${o.name.padEnd(width)}  ${o.status.padEnd(8)}  ${o.seconds.toFixed(1)}`);
  console.log("");
}

async function main() {
  const temp = await mkdtemp(join(tmpdir(), "baton-verify-"));
  const outcomes: Outcome[] = [];
  try {
    const fastSteps: Step[] = [
      { name: "typecheck", command: "pnpm", args: ["typecheck"] },
      { name: "lint", command: "pnpm", args: ["lint"] },
      { name: "build", command: "pnpm", args: ["build"] },
      { name: "secret scan", command: "gitleaks", args: ["git", ".", "--no-banner", "--redact"], secretScan: true },
    ];
    const fast = await runStage(fastSteps);
    outcomes.push(...fast);
    let stop = interrupted || fast.some((o) => o.status === "failed");

    if (!stop) {
      const unitReport = join(temp, "unit.json");
      const unit = await runStage([
        {
          name: "unit",
          command: "pnpm",
          args: ["vitest", "run", "--project", "unit", ...reportArgs(unitReport)],
          reportFile: unitReport,
        },
      ]);
      outcomes.push(...unit);
      stop = interrupted || unit.some((o) => o.status === "failed");
    }

    if (!stop) {
      const files = await browserTestFiles();
      const steps: Step[] = files.map((file, index) => {
        const reportFile = join(temp, `browser-${index}.json`);
        return {
          name: stepName(file),
          command: "pnpm",
          args: ["vitest", "run", "--project", "e2e", ...reportArgs(reportFile), file],
          reportFile,
        };
      });
      const browser = await runStage(steps, serial ? 1 : BROWSER_FILES_AT_ONCE);
      outcomes.push(...browser);
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }

  printTable(outcomes);
  const failed = outcomes.filter((o) => o.status === "failed");
  const passedTests = outcomes.reduce((total, o) => total + (o.counts?.passed ?? 0), 0);
  const skippedTests = outcomes.reduce((total, o) => total + (o.counts?.skipped ?? 0), 0);
  if (interrupted) {
    console.log("interrupted: stopped the running checks");
    process.exitCode = 1;
  } else if (failed.length > 0) {
    console.log(`failed: ${failed.map((o) => `${o.name} (${o.reason ?? "failed"})`).join("; ")}`);
    process.exitCode = 1;
  } else {
    console.log(`all checks passed: ${passedTests} tests, ${skippedTests} skipped`);
  }
}

try {
  await main();
} catch (error) {
  console.error(`verify: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
