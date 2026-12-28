/**
 * End-to-end check of the agent token benchmark (`scripts/bench-agent.ts`) with N = 1:
 * all four scenarios pass their own fixture-site verification, cross-check against server stats,
 * and output valid JSON cleanly.
 */
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { missingPrerequisite } from "./helpers.ts";

const execFileAsync = promisify(execFile);
const BENCH_SCRIPT = resolve("scripts/bench-agent.ts");

const missing = missingPrerequisite();
if (missing) console.warn(`skipping the benchmark e2e test: ${missing}`);

type BenchJson = {
  date: string;
  version: string;
  commit: string;
  counts: number[];
  fixed: { instructionsChars: number; toolsChars: number; fixedChars: number };
  durationMs: number;
  results: {
    scenario: string;
    entries: number;
    summary: {
      calls: number;
      writtenChars: number;
      readChars: number;
      onceChars: number;
      resentChars: number;
      onceTokensEst: number;
      resentTokensEst: number;
    };
    serverStats: { sentPageCommands: number; pageCommandsTotal: number; pageTextChars: number; consistent: boolean } | null;
  }[];
};

describe.skipIf(missing !== null)("agent token benchmark (N = 1)", () => {
  it("runs all four scenarios, verifies site entries, and outputs consistent JSON", async () => {
    const { stdout } = await execFileAsync(process.execPath, [BENCH_SCRIPT, "--counts", "1", "--json"], {
      timeout: 180_000,
    });
    const report = JSON.parse(stdout) as BenchJson;

    expect(report.counts).toEqual([1]);
    expect(report.fixed.fixedChars).toBeGreaterThan(0);
    expect(report.fixed.fixedChars).toBe(report.fixed.instructionsChars + report.fixed.toolsChars);
    expect(report.results).toHaveLength(4);

    const byId = new Map(report.results.map((r) => [r.scenario, r]));
    const full = byId.get("click-full");
    const short = byId.get("click-short");
    const auto = byId.get("automation");
    const surprise = byId.get("automation-surprise");

    if (!full || !short || !auto || !surprise) {
      throw new Error("missing one or more benchmark scenarios in JSON output");
    }

    // Automation finishes in 1 call; short click-by-click uses fewer calls and characters than full.
    expect(auto.summary.calls).toBe(1);
    expect(short.summary.calls).toBeLessThan(full.summary.calls);
    expect(short.summary.readChars).toBeLessThan(full.summary.readChars);
    expect(auto.summary.resentChars).toBeLessThan(surprise.summary.resentChars);
    expect(surprise.summary.resentChars).toBeLessThan(full.summary.resentChars);

    // Every scenario's server-stats cross-check is present and consistent (command count + read chars).
    for (const r of report.results) {
      expect(r.entries).toBe(1);
      expect(r.serverStats).not.toBeNull();
      expect(r.serverStats?.consistent).toBe(true);
      expect(r.serverStats?.pageCommandsTotal).toBe(r.serverStats?.sentPageCommands);
    }
    expect(auto.serverStats?.pageCommandsTotal).toBe(0);
    expect(auto.serverStats?.pageTextChars).toBe(0);
  }, 200_000);
});
