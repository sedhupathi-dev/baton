/**
 * Repeatable agent token benchmark (`pnpm bench:agent`).
 *
 * Plays four fixed scenarios over the same task (sign in and create N entries with a title,
 * price, category choice, and photo; N = 1, 5, 20 by default) against the fixture site through
 * a real `baton mcp` process over stdio, a real Baton server, and a real Chrome on Xvfb.
 *
 * No AI model is called: each scenario is a written, sensible sequence of MCP tool calls.
 *
 * Usage:
 *   pnpm bench:agent
 *   pnpm bench:agent --json
 *   pnpm bench:agent --counts 1
 *   pnpm bench:agent --counts 1,5,20
 */
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { type FixtureSite, startFixtureSite } from "@baton/fixture-site";
import { type RunningServer, runInit, startServer, startXvfb, type Xvfb } from "@baton/server";
import { BATON_VERSION, type Client } from "@baton/shared";
import { localClient } from "@baton/shared/socket";
import { Client as McpClient } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { chromium } from "playwright-core";
import {
  crossCheckServerStats,
  type FixedCost,
  formatTerminalTable,
  measureCallArgs,
  measureCallResult,
  measureFixed,
  type ScenarioId,
  type ScenarioResult,
  summarizeConversation,
  type ToolCallRecord,
} from "./bench-count.ts";

const ROOT = resolve(import.meta.dirname, "..");
const BATON_BIN = resolve(ROOT, "packages/baton/src/bin.ts");
const UPLOAD_LISTING = resolve(ROOT, "examples/upload-listing/upload-listing.ts");

const CATEGORIES = ["Home > Decor", "Home > Kitchen", "Garden > Tools", "Toys > Puzzles"] as const;
/** 1x1 PNG, matching `examples/upload-listing/upload-listing.ts`. */
const PHOTO = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64");

type Entry = { title: string; price: number; category: string };

export type BenchmarkReport = {
  date: string;
  version: string;
  commit: string;
  counts: number[];
  fixed: FixedCost;
  durationMs: number;
  assumptions: {
    tokensEstimate: string;
    counted: string[];
    notCounted: string[];
    resentModel: string;
  };
  results: ScenarioResult[];
};

function currentCommit(): string {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

function makeEntries(n: number): Entry[] {
  return Array.from({ length: n }, (_, i) => ({
    title: `Item ${String(i + 1).padStart(2, "0")}`,
    price: 100 + (i + 1) * 10,
    category: CATEGORIES[i % CATEGORIES.length] ?? CATEGORIES[0],
  }));
}

function extractRunId(text: string): string {
  const match = /^run:\s*(\S+)/m.exec(text);
  if (!match?.[1]) throw new Error(`could not find run id in MCP answer:\n${text}`);
  return match[1];
}

function firstText(result: Awaited<ReturnType<McpClient["callTool"]>>): string {
  const blocks = result.content as { type: string; text?: string }[];
  return blocks.find((b) => b.type === "text")?.text ?? "";
}

async function stopWatchdog(home: string): Promise<void> {
  const pid = Number(await readFile(join(home, "watchdog.pid"), "utf8").catch(() => "0"));
  if (pid > 0) {
    try {
      process.kill(pid);
    } catch {
      // already gone
    }
  }
}

/** Wraps a real MCP client over stdio and records every call's written and read characters. */
class MeasuredMcp {
  readonly client: McpClient;
  readonly transport: StdioClientTransport;
  private calls: ToolCallRecord[] = [];
  private sentPageCommands = 0;
  private readonly stderrChunks: string[] = [];

  constructor(home: string) {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v;
    }
    env.BATON_HOME = home;

    this.transport = new StdioClientTransport({
      command: process.execPath,
      args: [BATON_BIN, "mcp"],
      env,
      stderr: "pipe",
    });
    this.transport.stderr?.on("data", (chunk: Buffer) => this.stderrChunks.push(chunk.toString("utf8")));
    this.client = new McpClient({ name: "bench-agent", version: "1.0.0" });
  }

  async connect(): Promise<FixedCost> {
    await this.client.connect(this.transport);
    const listed = await this.client.listTools();
    return measureFixed(this.client.getInstructions() ?? "", listed.tools);
  }

  resetLog(): void {
    this.calls = [];
    this.sentPageCommands = 0;
  }

  getLog(): readonly ToolCallRecord[] {
    return this.calls;
  }

  getSentPageCommands(): number {
    return this.sentPageCommands;
  }

  stderr(): string {
    return this.stderrChunks.join("");
  }

  async call(name: string, args: Record<string, unknown> = {}, timeout = 60_000): Promise<string> {
    if (name === "page_snapshot" || name === "page_screenshot") {
      this.sentPageCommands += 1;
    } else if (name === "page_act" && Array.isArray(args.commands)) {
      this.sentPageCommands += args.commands.length;
    }
    const writtenChars = measureCallArgs(name, args);
    const res = await this.client.callTool({ name, arguments: args }, { timeout });
    const measured = measureCallResult({
      content: res.content as ReadonlyArray<{ type: string; text?: string }>,
      isError: res.isError === true,
    });
    this.calls.push({ name, writtenChars, ...measured });
    const text = firstText(res);
    if (measured.isError) {
      throw new Error(`MCP tool ${name} failed:\n${text}`);
    }
    return text;
  }

  async close(): Promise<void> {
    await this.client.close().catch(() => {});
  }
}

/** Verifies on the fixture site that every expected entry was really created with a photo. */
async function verifySiteEntries(siteUrl: string, expected: readonly Entry[], scenario: ScenarioId): Promise<void> {
  const res = await fetch(`${siteUrl}/__state`);
  if (!res.ok) throw new Error(`failed to read fixture site state: HTTP ${res.status}`);
  const state = (await res.json()) as {
    listings: { id: string; title: string; price: number; category: string; photo: string }[];
  };
  if (state.listings.length !== expected.length) {
    throw new Error(`${scenario}: expected ${expected.length} entries on site, found ${state.listings.length}`);
  }
  for (let i = 0; i < expected.length; i++) {
    const want = expected[i];
    const got = state.listings[i];
    if (!want || !got || got.title !== want.title || got.price !== want.price || got.category !== want.category || !got.photo) {
      throw new Error(`${scenario}: entry ${i + 1} mismatch: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
    }
  }
}

async function resetSite(siteUrl: string): Promise<void> {
  const res = await fetch(`${siteUrl}/__reset`, { method: "POST" });
  if (!res.ok) throw new Error(`failed to reset fixture site: HTTP ${res.status}`);
}

/** Signs profile `acct-a` into the fixture site outside measurement (simulating an already-signed-in profile). */
async function signInProfile(api: Client, siteUrl: string): Promise<void> {
  let b = (await api.call("browsers.list")).find((x) => x.profile === "acct-a");
  if (!b?.port) {
    await api.call("browser.open", { params: { name: "acct-a" }, body: {} });
    b = (await api.call("browsers.list")).find((x) => x.profile === "acct-a");
  }
  if (!b?.port) throw new Error("acct-a browser did not open for setup sign-in");
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${b.port}`);
  try {
    const context = browser.contexts()[0];
    if (!context) throw new Error("acct-a browser has no context");
    const page = await context.newPage();
    try {
      await page.goto(`${siteUrl}/login`);
      await page.getByLabel("Username").fill("demo");
      await page.getByLabel("Password").fill("demo123");
      await page.getByRole("button", { name: "Sign in" }).click();
      await page.waitForURL("**/dashboard");
    } finally {
      await page.close().catch(() => {});
    }
  } finally {
    await browser.close().catch(() => {});
  }
}

/**
 * Scenario 1: Click by click, full pages.
 * Manual run on a signed-in profile; one action per call returning a full page snapshot after
 * every action, with no needless extra calls.
 */
async function playClickFull(mcp: MeasuredMcp, siteUrl: string, entries: readonly Entry[], photoPath: string): Promise<string> {
  const started = await mcp.call("takeover_start", { profile: "acct-a", url: `${siteUrl}/listings/new` });
  const runId = extractRunId(started);

  const actFull = (command: Record<string, unknown>) =>
    mcp.call("page_act", { run: runId, commands: [command, { kind: "snapshot", view: "full" }] });

  // Read the new-listing form, then create each entry one action at a time.
  await mcp.call("page_snapshot", { run: runId, view: "full" });

  for (const [i, entry] of entries.entries()) {
    if (i > 0) {
      await actFull({ kind: "click", target: { role: "link", name: "New listing" } });
    }
    await actFull({ kind: "fill", target: { label: "Title", exact: true }, value: entry.title });
    await actFull({ kind: "fill", target: { label: "Price" }, value: String(entry.price) });
    await actFull({ kind: "fill", target: { role: "combobox", name: "Category" }, value: entry.category });
    await actFull({ kind: "click", target: { role: "option", name: entry.category, exact: true } });
    await actFull({ kind: "click", target: { role: "button", name: "Next" } });
    await actFull({ kind: "upload", target: { label: "Photo" }, files: [photoPath] });
    await actFull({ kind: "click", target: { role: "button", name: "Submit listing" } });
  }

  await mcp.call("takeover_resume", { run: runId });
  return runId;
}

/**
 * Scenario 2: Click by click, short pages.
 * Manual run on a signed-in profile using `view: "usable"`, `changes: true`, and batched `page_act`
 * calls as well as a careful agent can: the first entry goes page by page so the agent sees each
 * form, and from the second entry on (form known, batch stops on first failure) one call handles
 * each entry end to end with a trailing `changes` snapshot.
 */
async function playClickShort(mcp: MeasuredMcp, siteUrl: string, entries: readonly Entry[], photoPath: string): Promise<string> {
  const started = await mcp.call("takeover_start", { profile: "acct-a", url: `${siteUrl}/listings/new` });
  const runId = extractRunId(started);

  for (const [i, entry] of entries.entries()) {
    if (i === 0) {
      // First entry: inspect the details form, fill and advance to inspect the photo page, then submit.
      await mcp.call("page_snapshot", { run: runId, view: "usable" });
      await mcp.call("page_act", {
        run: runId,
        commands: [
          { kind: "fill", target: { label: "Title", exact: true }, value: entry.title },
          { kind: "fill", target: { label: "Price" }, value: String(entry.price) },
          { kind: "fill", target: { role: "combobox", name: "Category" }, value: entry.category },
          { kind: "click", target: { role: "option", name: entry.category, exact: true } },
          { kind: "click", target: { role: "button", name: "Next" } },
          { kind: "snapshot", view: "usable", changes: true },
        ],
      });
      await mcp.call("page_act", {
        run: runId,
        commands: [
          { kind: "upload", target: { label: "Photo" }, files: [photoPath] },
          { kind: "click", target: { role: "button", name: "Submit listing" } },
          { kind: "snapshot", view: "usable", changes: true },
        ],
      });
    } else {
      // Subsequent entries: form is known and `page_act` stops on first failure, so one batch per entry.
      await mcp.call("page_act", {
        run: runId,
        commands: [
          { kind: "click", target: { role: "link", name: "New listing" } },
          { kind: "fill", target: { label: "Title", exact: true }, value: entry.title },
          { kind: "fill", target: { label: "Price" }, value: String(entry.price) },
          { kind: "fill", target: { role: "combobox", name: "Category" }, value: entry.category },
          { kind: "click", target: { role: "option", name: entry.category, exact: true } },
          { kind: "click", target: { role: "button", name: "Next" } },
          { kind: "upload", target: { label: "Photo" }, files: [photoPath] },
          { kind: "click", target: { role: "button", name: "Submit listing" } },
          { kind: "snapshot", view: "usable", changes: true },
        ],
      });
    }
  }

  await mcp.call("takeover_resume", { run: runId });
  return runId;
}

async function waitUntilDone(mcp: MeasuredMcp, runId: string, initialAnswer: string, scenario: string): Promise<void> {
  let answer = initialAnswer;
  while (answer.includes("status: running") || answer.includes("status: queued")) {
    answer = await mcp.call("runs_wait", { run: runId });
  }
  if (!answer.includes("status: done")) {
    throw new Error(`${scenario} did not finish:\n${answer}`);
  }
}

/**
 * Scenario 3: Automation.
 * Profile is already signed in (standard Baton workflow); one `run_upload-listing` call runs to completion.
 */
async function playAutomation(mcp: MeasuredMcp, siteUrl: string, entries: readonly Entry[]): Promise<string> {
  const res = await mcp.call("run_upload-listing", {
    profile: "acct-a",
    input: { site: siteUrl, listings: entries },
  });
  const runId = extractRunId(res);
  await waitUntilDone(mcp, runId, res, "automation");
  return runId;
}

/**
 * Scenario 4: Automation with one surprise.
 * Profile is signed out; the automation stops once on sign-in, is claimed, inspected with a usable
 * snapshot, fixed in one batched `page_act`, resumed, and waited to completion.
 */
async function playAutomationSurprise(mcp: MeasuredMcp, siteUrl: string, entries: readonly Entry[]): Promise<string> {
  const stopped = await mcp.call("run_upload-listing", {
    profile: "acct-a",
    input: { site: siteUrl, listings: entries },
  });
  if (!stopped.includes("status: needs takeover")) {
    throw new Error(`automation-surprise did not stop for takeover:\n${stopped}`);
  }
  const runId = extractRunId(stopped);

  await mcp.call("takeover_claim", { run: runId });
  await mcp.call("page_snapshot", { run: runId, view: "usable" });
  await mcp.call("page_act", {
    run: runId,
    commands: [
      { kind: "fill", target: { label: "Username" }, value: "demo" },
      { kind: "fill", target: { label: "Password" }, value: "demo123" },
      { kind: "click", target: { role: "button", name: "Sign in" } },
      { kind: "snapshot", view: "usable", changes: true },
    ],
  });
  await mcp.call("takeover_resume", { run: runId });

  const waited = await mcp.call("runs_wait", { run: runId });
  await waitUntilDone(mcp, runId, waited, "automation-surprise");
  return runId;
}

/** Runs the full benchmark for the requested entry counts and always cleans up all processes and temp files. */
export async function runBenchmark(options: { counts?: number[] } = {}): Promise<BenchmarkReport> {
  const counts = options.counts ?? [1, 5, 20];
  const startedAt = performance.now();

  let home: string | null = null;
  let xvfb: Xvfb | null = null;
  let site: FixtureSite | null = null;
  let server: RunningServer | null = null;
  let api: Client | null = null;
  let mcp: MeasuredMcp | null = null;
  let cleaned = false;

  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    await mcp?.close().catch(() => {});
    if (api) {
      const activeRuns = (await api.call("runs.list").catch(() => null))?.runs ?? [];
      for (const r of activeRuns) {
        if (["queued", "running", "needs_takeover"].includes(r.status)) {
          await api.call("runs.stop", { params: { id: r.id } }).catch(() => {});
        }
      }
      const browsers = await api.call("browsers.list").catch(() => []);
      for (const b of browsers) {
        await api.call("browser.close", { params: { name: b.profile }, query: { force: true } }).catch(() => {});
      }
    }
    await server?.stop().catch(() => {});
    if (home) await stopWatchdog(home);
    xvfb?.stop();
    await site?.stop().catch(() => {});
    if (home) {
      await new Promise((r) => setTimeout(r, 200));
      await rm(home, { recursive: true, force: true }).catch(() => {});
    }
  };

  const onSignal = (sig: NodeJS.Signals) => {
    void cleanup().finally(() => {
      process.exit(sig === "SIGINT" ? 130 : 143);
    });
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    home = await mkdtemp(join(tmpdir(), "baton-bench-"));
    const display = await startXvfb();
    xvfb = display;
    const fixtureSite = await startFixtureSite();
    site = fixtureSite;
    await runInit({ home, host: "127.0.0.1", port: 4700, password: "a long password" });
    server = await startServer({
      home,
      host: "127.0.0.1",
      port: 0,
      sweepIntervalMs: 60 * 60 * 1000,
      display: { ensure: async () => ({ kind: "xvfb" as const, display: display.display }) },
    });
    const clientApi = localClient(join(home, "baton.sock"));
    api = clientApi;
    await clientApi.call("groups.create", { body: { name: "team" } });
    await clientApi.call("profiles.create", { body: { name: "acct-a", group: "team" } });

    // Wrap `examples/upload-listing` with `pace: "brisk"` (same name, schema, steps, and screens)
    // so N = 20 completes well within one 50 s MCP wait window with repeatable call counts.
    const benchAutomation = join(home, "upload-listing.ts");
    await writeFile(
      benchAutomation,
      `import uploadListing from ${JSON.stringify(UPLOAD_LISTING)};\nexport default { ...uploadListing, pace: "brisk" as const };\n`,
    );
    await clientApi.call("automations.add", { body: { path: benchAutomation } });

    const photoPath = join(home, "photo.png");
    await writeFile(photoPath, PHOTO);

    const measuredMcp = new MeasuredMcp(home);
    mcp = measuredMcp;
    const fixed = await measuredMcp.connect();

    const scenarios: {
      id: ScenarioId;
      label: string;
      preSignIn?: boolean;
      run: (entries: readonly Entry[]) => Promise<string>;
    }[] = [
      {
        id: "click-full",
        label: "Click by click, full pages",
        preSignIn: true,
        run: (entries) => playClickFull(measuredMcp, fixtureSite.url, entries, photoPath),
      },
      {
        id: "click-short",
        label: "Click by click, short pages",
        preSignIn: true,
        run: (entries) => playClickShort(measuredMcp, fixtureSite.url, entries, photoPath),
      },
      {
        id: "automation",
        label: "Automation",
        preSignIn: true,
        run: (entries) => playAutomation(measuredMcp, fixtureSite.url, entries),
      },
      {
        id: "automation-surprise",
        label: "Automation with one surprise",
        run: (entries) => playAutomationSurprise(measuredMcp, fixtureSite.url, entries),
      },
    ];

    const results: ScenarioResult[] = [];

    for (const n of counts) {
      const entries = makeEntries(n);
      for (const sc of scenarios) {
        await resetSite(fixtureSite.url);
        if (sc.preSignIn) await signInProfile(clientApi, fixtureSite.url);

        measuredMcp.resetLog();
        const t0 = performance.now();
        const runId = await sc.run(entries);
        const durationMs = Math.round(performance.now() - t0);

        await verifySiteEntries(fixtureSite.url, entries, sc.id);

        const summary = summarizeConversation(fixed.fixedChars, measuredMcp.getLog());
        const runDetail = await clientApi.call("runs.get", { params: { id: runId } });
        const serverStats = crossCheckServerStats(runId, summary.readChars, measuredMcp.getSentPageCommands(), runDetail.stats);
        if (serverStats && !serverStats.consistent) {
          throw new Error(
            `${sc.id} (N=${n}): server stats mismatch (sent ${serverStats.sentPageCommands} cmds vs server ${serverStats.pageCommandsTotal}, MCP read ${summary.readChars} vs server pageTextChars ${serverStats.pageTextChars})`,
          );
        }

        results.push({
          scenario: sc.id,
          label: sc.label,
          entries: n,
          durationMs,
          summary,
          serverStats,
        });
      }
    }

    return {
      date: new Date().toISOString().slice(0, 10),
      version: BATON_VERSION,
      commit: currentCommit(),
      counts,
      fixed,
      durationMs: Math.round(performance.now() - startedAt),
      assumptions: {
        tokensEstimate: "characters / 4 (rounded)",
        counted: [
          "MCP server instructions",
          "MCP tools/list JSON",
          "Tool call name + arguments JSON",
          "Text content blocks in tool answers",
        ],
        notCounted: [
          "JSON-RPC 2.0 envelope and content-block wrappers",
          "Image base64 bytes (images counted separately)",
          "User prompt, model thinking, final assistant reply, and prompt caching",
        ],
        resentModel:
          "Chat-style agent without prompt caching: each turn resends fixed context plus all prior calls and answers, plus one final turn after the last answer.",
      },
      results,
    };
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await cleanup();
  }
}

function parseCliArgs(argv: readonly string[]): { json: boolean; counts: number[] } {
  let json = false;
  let counts = [1, 5, 20];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === "--json") {
      json = true;
    } else if (arg === "--counts") {
      const raw = argv[++i];
      if (!raw) throw new Error("--counts requires a comma-separated list of positive integers (e.g. --counts 1,5,20)");
      counts = raw.split(",").map((part) => {
        const n = Number(part.trim());
        if (!Number.isInteger(n) || n <= 0) throw new Error(`invalid count "${part}"`);
        return n;
      });
    } else {
      throw new Error(`unknown option "${arg}"`);
    }
  }
  return { json, counts };
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const report = await runBenchmark({ counts: opts.counts });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      console.log(
        `Baton agent benchmark · v${report.version} (${report.commit}) · ${report.date} · ${(report.durationMs / 1000).toFixed(1)}s`,
      );
      console.log("");
      console.log(formatTerminalTable(report.results, report.fixed));
    }
  } catch (err) {
    console.error(`bench:agent: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
