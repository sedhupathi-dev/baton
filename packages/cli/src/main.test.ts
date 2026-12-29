import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BATON_VERSION } from "@baton/shared";
import { writeCliConfig } from "@baton/shared/cli-config";
import type { Prompter } from "@baton/shared/terminal";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CliDeps, main } from "./index.ts";

type Call = { method: string; path: string; body: unknown; auth: string | null };
type Reply = { status: number; body: unknown };

const at = "2026-11-22T10:00:00.000Z";
const browser = (profile: string, overLimit = false) => ({
  profile,
  state: "open",
  pid: 4242,
  port: 9333,
  display: 99,
  openedAt: at,
  overLimit,
  holders: [{ id: "h1", kind: "manual", since: at, lastActiveAt: at }],
  idleSince: null,
});
const detail = {
  name: "acct-a",
  group: "team",
  createdAt: at,
  settings: {},
  browser: null,
  effective: {
    idleCloseMin: { value: 15, source: "default" },
    windowSize: { value: "1920,1080", source: "default" },
    runsPerProfile: { value: "one-per-site", source: "default" },
    takeoverTimeoutMin: { value: 30, source: "default" },
    defaultPriority: { value: 0, source: "default" },
    redactSelectors: { value: [], source: "default" },
    agentAccess: { value: "full", source: "default" },
    about: { value: null, source: "default" },
    proxy: { value: null, source: "default" },
    proxySecret: { value: null, source: "default" },
    proxyBypass: { value: [], source: "default" },
  },
};

let dir: string;
let calls: Call[];
let replies: ((c: Call) => Reply | undefined)[];
let out: string[];
let err: string[];
let answers: string[];

const fakeFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const call: Call = {
    method: init?.method ?? "GET",
    path: url.pathname + url.search,
    body: init?.body ? JSON.parse(String(init.body)) : undefined,
    auth: (init?.headers as Record<string, string> | undefined)?.authorization ?? null,
  };
  calls.push(call);
  for (const r of replies) {
    const reply = r(call);
    if (reply) return new Response(JSON.stringify(reply.body), { status: reply.status });
  }
  return new Response(JSON.stringify({ error: "not_found", message: `no fake for ${call.method} ${call.path}` }), { status: 404 });
};

const prompter: Prompter = {
  ask: async () => answers.shift() ?? "",
  askHidden: async () => answers.shift() ?? "",
};

function deps(over: Partial<CliDeps> = {}): CliDeps {
  return {
    io: { out: (l) => out.push(l), err: (l) => err.push(l) },
    env: { BATON_HOME: dir }, // no server here, so the saved login is used
    interactive: true,
    prompter,
    configPath: join(dir, "cli.json"),
    fetch: fakeFetch,
    ...over,
  };
}

const run = (...argv: string[]) => main(argv, deps());

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "baton-cli-"));
  calls = [];
  replies = [];
  out = [];
  err = [];
  answers = [];
  await writeCliConfig({ url: "http://baton:4700", token: "bt_saved", tokenId: "t1" }, join(dir, "cli.json"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("dispatch", () => {
  it("prints the version and help", async () => {
    expect(await run("--version")).toBe(0);
    expect(out).toEqual([BATON_VERSION]);
    expect(await run("--help")).toBe(0);
    expect(out[1]).toMatch(/^Usage: baton <command>/);
  });
  it("explains unknown commands and wrong usage with exit code 2", async () => {
    expect(await run("nope")).toBe(2);
    expect(err[0]).toMatch(/^unknown command: nope/);
    expect(await run("profile", "move", "acct-a")).toBe(2);
    expect(err.at(-1)).toMatch(/usage: baton profile move <name> <group>/);
    expect(await run("config", "set")).toBe(2);
    expect(await run("group", "set", "team", "notakeyvalue")).toBe(2);
  });
  it("checks settings before sending anything", async () => {
    expect(await run("config", "set", "maxBrowsers=0")).toBe(2);
    expect(err[0]).toMatch(/invalid settings: maxBrowsers/);
    expect(calls).toEqual([]);
  });
  it("says how to connect when there's no saved server and no local one", async () => {
    await rm(join(dir, "cli.json"));
    expect(await main(["status"], deps({ env: { BATON_HOME: dir } }))).toBe(1);
    expect(err[0]).toMatch(/no baton server on this machine .*`baton serve`.*`baton login --url <url>`/);
  });
});

describe("commands", () => {
  const status = {
    version: BATON_VERSION,
    browsers: { open: 1, max: 2 },
    display: { auto: "xvfb" as const, available: { xvfb: true, window: false, headless: true } },
    runs: { queued: 0, running: 0, resting: 0, needsTakeover: 0, nextStartAt: null },
    machine: null,
  };
  const MB = 1024 ** 2;
  const GB = 1024 ** 3;
  const disk = {
    at,
    parts: { profiles: 2.9 * GB, runs: 210 * MB, uploads: 40 * MB, downloads: 30 * MB, trash: 0, database: 20 * MB, backups: 0, other: 0 },
    total: 2.9 * GB + 300 * MB,
    free: 75 * GB,
  };
  const answer = (diskReply: Reply) =>
    replies.push((c) => (c.path === "/api/status" ? { status: 200, body: status } : c.path === "/api/disk" ? diskReply : undefined));
  const rounded = { ...disk, parts: { ...disk.parts, profiles: Math.round(2.9 * GB) }, total: Math.round(disk.total) };

  it("shows the disk use in status, as a line and in --json", async () => {
    answer({ status: 200, body: rounded });
    expect(await run("status")).toBe(0);
    expect(out).toContain("display   auto (virtual screen (xvfb))");
    expect(out.at(-1)).toBe("disk      3.2 GB used (profiles 2.9 GB, runs 210 MB, other 90 MB), 75 GB free");
    out = [];
    expect(await run("status", "--json")).toBe(0);
    expect(JSON.parse(out[0] ?? "")).toEqual({ ...status, disk: rounded });
  });

  it("prints the rest of the status when the disk call fails", async () => {
    answer({ status: 500, body: { error: "internal", message: "something went wrong" } });
    expect(await run("status")).toBe(0);
    expect(out).toContain("browsers  1 of 2 in use");
    expect(out.at(-1)).toBe("disk      unknown (the server couldn't say)");
    out = [];
    expect(await run("status", "--json")).toBe(0);
    expect(JSON.parse(out[0] ?? "")).toEqual({ ...status, disk: null });
    expect(err).toEqual([]);
  });

  it("sends typed settings and prints them", async () => {
    replies.push((c) =>
      c.path === "/api/settings"
        ? { status: 200, body: { stored: { maxBrowsers: 3 }, effective: { ...defaults(), maxBrowsers: 3 } } }
        : undefined,
    );
    expect(await run("config", "set", "maxBrowsers=3", "takeoverTimeoutMin=null")).toBe(0);
    expect(calls[0]).toMatchObject({
      method: "PATCH",
      body: { set: { maxBrowsers: 3, takeoverTimeoutMin: null } },
      auth: "Bearer bt_saved",
    });
    expect(out.join("\n")).toMatch(/maxBrowsers\s+3\s+yes/);
  });
  it("prefers BATON_URL and BATON_TOKEN over the saved sign-in", async () => {
    replies.push(() => ({ status: 200, body: [] }));
    await main(["group", "list"], deps({ env: { BATON_URL: "http://other:1", BATON_TOKEN: "bt_env" } }));
    expect(calls[0]?.auth).toBe("Bearer bt_env");
  });
  it("uses BATON_TOKEN with the saved server too, and never another way in when it's empty", async () => {
    replies.push(() => ({ status: 200, body: [] }));
    await main(["group", "list"], deps({ env: { BATON_HOME: "/nonexistent", BATON_TOKEN: "bt_env" } }));
    expect(calls[0]?.auth).toBe("Bearer bt_env");
    expect(await main(["group", "list"], deps({ env: { BATON_HOME: "/nonexistent", BATON_TOKEN: "" } }))).toBe(1);
    expect(calls).toHaveLength(1);
  });
  it("prints JSON with --json", async () => {
    replies.push(() => ({ status: 200, body: detail }));
    expect(await run("profile", "show", "acct-a", "--json")).toBe(0);
    expect(JSON.parse(out[0] ?? "")).toMatchObject({ name: "acct-a" });
  });
  it("prints API errors as JSON with --json and exit code 1", async () => {
    replies.push(() => ({ status: 404, body: { error: "not_found", message: "no profile named x" } }));
    expect(await run("profile", "show", "x", "--json")).toBe(1);
    expect(JSON.parse(out[0] ?? "")).toEqual({ error: "not_found", message: "no profile named x" });
  });
});

describe("profile open and the browser limit", () => {
  const overLimit = {
    status: 409,
    body: {
      error: "over_limit",
      message: "all 2 browsers are in use; open anyway with overLimit",
      details: {
        open: 2,
        max: 2,
        browsers: ["acct-a", "acct-b"],
        machine: {
          cpus: 4,
          load1: 1.2,
          load5: 1,
          load15: 0.8,
          cpuPercent: 34,
          memoryTotalMb: 8000,
          memoryAvailableMb: 3000,
        },
      },
    },
  };
  const opened = (c: Call) =>
    (c.body as { overLimit?: boolean }).overLimit ? { status: 200, body: { browser: browser("acct-c", true), holderId: "h1" } } : overLimit;

  it("asks, shows the machine's load, and opens over the limit on yes", async () => {
    replies.push(opened);
    answers.push("y");
    expect(await run("profile", "open", "acct-c")).toBe(0);
    expect(err.join("\n")).toMatch(/All 2 browsers are in use \(acct-a, acct-b\)/);
    expect(err.join("\n")).toMatch(/CPU 34% · memory 63% used \(3000 MB free\) · load 1.2 \/ 1 \/ 0.8 on 4 threads/);
    expect(calls.map((c) => c.body)).toEqual([{ overLimit: false }, { overLimit: true }]);
    expect(out[0]).toMatch(/acct-c: browser open \(pid 4242, over the limit\)/);
  });
  it("doesn't open on no", async () => {
    replies.push(opened);
    answers.push("n");
    expect(await run("profile", "open", "acct-c")).toBe(3);
    expect(calls).toHaveLength(1);
  });
  it("never asks when nobody is at the terminal or with --json", async () => {
    replies.push(opened);
    expect(await main(["profile", "open", "acct-c"], deps({ interactive: false }))).toBe(3);
    expect(err.at(-1)).toMatch(/Add --over-limit to open it anyway/);
    expect(await run("profile", "open", "acct-c", "--json")).toBe(3);
    expect(JSON.parse(out.at(-1) ?? "")).toMatchObject({ error: "over_limit", details: { max: 2 } });
  });
  it("opens over the limit straight away with --over-limit", async () => {
    replies.push(opened);
    expect(await run("profile", "open", "acct-c", "--over-limit")).toBe(0);
    expect(calls).toHaveLength(1);
  });
});

describe("login and logout", () => {
  it("signs in with the password and saves the token", async () => {
    replies.push((c) =>
      c.path === "/api/tokens"
        ? { status: 200, body: { id: "t9", name: "cli", scope: "full", createdAt: at, lastUsedAt: null, token: "bt_new" } }
        : undefined,
    );
    answers.push("the password");
    expect(await run("login", "--url", "http://server:4700")).toBe(0);
    expect(calls[0]).toMatchObject({ method: "POST", path: "/api/tokens", auth: null, body: { password: "the password" } });
    expect(JSON.parse(await readFile(join(dir, "cli.json"), "utf8"))).toEqual({
      url: "http://server:4700",
      token: "bt_new",
      tokenId: "t9",
    });
  });
  it("revokes the token on logout and forgets it", async () => {
    replies.push(() => ({ status: 200, body: { ok: true } }));
    expect(await run("logout")).toBe(0);
    expect(calls[0]).toMatchObject({ method: "DELETE", path: "/api/tokens/t1" });
    await expect(readFile(join(dir, "cli.json"))).rejects.toThrow();
  });
  it("creates full and agent tokens and shows scope in token list", async () => {
    replies.push((c) =>
      c.path === "/api/tokens" && c.method === "POST"
        ? {
            status: 200,
            body: {
              id: "t2",
              name: "bot",
              scope: (c.body as { scope?: string }).scope ?? "full",
              createdAt: at,
              lastUsedAt: null,
              token: "bt_agent",
            },
          }
        : undefined,
    );
    expect(await run("token", "create", "bot", "--agent")).toBe(0);
    expect(calls[0]).toMatchObject({ method: "POST", path: "/api/tokens", body: { name: "bot", scope: "agent" } });
    expect(out.join("\n")).toContain("scope agent");

    out.length = 0;
    replies.length = 0;
    replies.push(() => ({
      status: 200,
      body: [
        { id: "t1", name: "admin", scope: "full", createdAt: at, lastUsedAt: null },
        { id: "t2", name: "bot", scope: "agent", createdAt: at, lastUsedAt: null },
      ],
    }));
    expect(await run("token", "list")).toBe(0);
    const table = out.join("\n");
    expect(table).toContain("scope");
    expect(table).toContain("full");
    expect(table).toContain("agent");
  });
});

describe("runs", () => {
  const runDetail = (status: string, extra: Record<string, unknown> = {}) => ({
    id: "r_1",
    automation: "upload-listing",
    profile: "acct-a",
    status,
    createdAt: at,
    startedAt: at,
    endedAt: null,
    step: "details",
    item: { index: 0, total: 2 },
    reason: null,
    error: null,
    input: {},
    state: null,
    result: null,
    unfinishedStep: null,
    controller: null,
    controlRequest: null,
    priority: 0,
    notBefore: null,
    waitingFor: null,
    pace: "normal",
    handoverAtEnd: false,
    atEnd: false,
    solveCheck: null,
    files: [],
    stats: null,
    ...extra,
  });

  it("queues a run with input from a file", async () => {
    const file = join(dir, "listings.json");
    await writeFile(file, JSON.stringify({ listings: [{ title: "Brass lamp" }] }));
    replies.push((c) => (c.method === "POST" && c.path === "/api/runs" ? { status: 200, body: runDetail("queued") } : undefined));
    expect(await run("run", "upload-listing", "--profile", "acct-a", "--input", `@${file}`)).toBe(0);
    expect(calls[0]?.body).toEqual({ automation: "upload-listing", profile: "acct-a", input: { listings: [{ title: "Brass lamp" }] } });
    expect(out.join("\n")).toMatch(/r_1 queued/);
  });

  it("adds hooks for one run, following the takeover and end events by default", async () => {
    replies.push((c) => (c.method === "POST" && c.path === "/api/runs" ? { status: 200, body: runDetail("queued") } : undefined));
    expect(await run("run", "upload-listing", "-p", "acct-a", "--hook-cmd", "./notify.sh", "--no-default-hooks")).toBe(0);
    expect(calls[0]?.body).toMatchObject({
      hooks: [{ on: ["run.needs_takeover", "run.parked", "run.done", "run.failed", "run.stopped"], command: "./notify.sh" }],
      noDefaultHooks: true,
    });
    expect(await run("run", "upload-listing", "-p", "acct-a", "--hook-url", "http://x", "--hook-on", "run.nope")).toBe(2);
  });

  it("refuses input that isn't JSON and a missing profile", async () => {
    expect(await run("run", "upload-listing", "--profile", "acct-a", "--input", "{nope")).toBe(2);
    expect(await run("run", "upload-listing")).toBe(2);
    expect(calls).toEqual([]);
  });

  it("waits for the run with --wait and exits 4 when it needs a takeover", async () => {
    const states = [runDetail("running"), runDetail("needs_takeover", { reason: "OTP screen" })];
    replies.push((c) => (c.method === "POST" ? { status: 200, body: runDetail("queued") } : undefined));
    replies.push((c) => (c.path === "/api/runs/r_1" ? { status: 200, body: states.shift() } : undefined));
    expect(await run("run", "upload-listing", "-p", "acct-a", "--wait")).toBe(4);
    expect(out.join("\n")).toMatch(/needs takeover[\s\S]*OTP screen/);
  });

  it("follows the log until the run ends", async () => {
    const line = (message: string) => ({ at, level: "info", step: "open", item: 0, message });
    const pages = [
      { lines: [line("opening")], next: 1, ended: false },
      { lines: [line("done")], next: 2, ended: true },
    ];
    replies.push((c) => (c.path.startsWith("/api/runs/r_1/log") ? { status: 200, body: pages.shift() } : undefined));
    expect(await run("runs", "log", "r_1", "--follow")).toBe(0);
    expect(calls.map((c) => c.path)).toEqual(["/api/runs/r_1/log?after=0", "/api/runs/r_1/log?after=1"]);
    expect(out).toEqual([expect.stringMatching(/info {2}\[open #1\] opening$/), expect.stringMatching(/\[open #1\] done$/)]);
  });

  it("claims a run and passes the claim from BATON_CLAIM on later commands", async () => {
    replies.push((c) =>
      c.path === "/api/runs/r_1/claim"
        ? {
            status: 200,
            body: {
              claimId: "cl_9",
              run: runDetail("needs_takeover", { controller: { name: "my-agent", via: "cli", since: at, lastActiveAt: at } }),
            },
          }
        : undefined,
    );
    replies.push((c) => (c.path === "/api/runs/r_1/resume" ? { status: 200, body: runDetail("running") } : undefined));
    expect(await run("takeover", "claim", "r_1", "--as", "my-agent")).toBe(0);
    expect(out).toEqual(["cl_9"]);
    expect(calls[0]?.body).toEqual({ as: "my-agent", when: "step" });
    expect(await main(["resume", "r_1", "--from", "details"], deps({ env: { BATON_HOME: dir, BATON_CLAIM: "cl_9" } }))).toBe(0);
    expect(calls[1]?.body).toEqual({ claim: "cl_9", from: "details" });
  });

  it("asks for a hold at the end with --handover-at-end", async () => {
    replies.push((c) => (c.method === "POST" && c.path === "/api/runs" ? { status: 200, body: runDetail("queued") } : undefined));
    expect(await run("run", "upload-listing", "-p", "acct-a", "--handover-at-end")).toBe(0);
    expect(calls[0]?.body).toMatchObject({ handoverAtEnd: true });
  });

  it("starts a manual run, waits for its browser, and prints the claim once control passes at the end", async () => {
    const controller = { name: "my-agent", via: "cli", since: at, lastActiveAt: at };
    const manual = (status: string, extra: Record<string, unknown> = {}) =>
      runDetail(status, { automation: "manual", handoverAtEnd: true, ...extra });
    const states = [manual("queued", { waitingFor: "no free browser" }), manual("running")];
    replies.push((c) => (c.path === "/api/manual-runs" ? { status: 200, body: manual("queued") } : undefined));
    replies.push((c) => (c.path === "/api/runs/r_1" && c.method === "GET" ? { status: 200, body: states.shift() } : undefined));
    replies.push((c) =>
      c.path === "/api/runs/r_1/claim"
        ? { status: 200, body: { claimId: "cl_9", run: manual("needs_takeover", { atEnd: true, controller }) } }
        : undefined,
    );
    expect(await run("takeover", "start", "acct-a", "--url", "https://app.example.com/listings", "--as", "my-agent")).toBe(0);
    expect(calls.map((c) => c.path)).toEqual(["/api/manual-runs", "/api/runs/r_1", "/api/runs/r_1", "/api/runs/r_1/claim"]);
    expect(calls[0]?.body).toEqual({ profile: "acct-a", url: "https://app.example.com/listings" });
    expect(calls[3]?.body).toEqual({ as: "my-agent", when: "end" });
    expect(out).toEqual(["cl_9"]);
    expect(err.join("\n")).toMatch(
      /Waiting: no free browser[\s\S]*Manual run r_1 on acct-a: you control it as my-agent\. .*baton resume r_1/,
    );
  });

  it("sends page commands with the claim, and refuses an unclear element", async () => {
    replies.push((c) =>
      c.path === "/api/runs/r_1/page"
        ? { status: 200, body: { url: "https://app.example.com/new", title: "New", text: null, file: null } }
        : undefined,
    );
    const env = { BATON_HOME: dir, BATON_CLAIM: "cl_9" };
    expect(await main(["page", "fill", "r_1", "Brass lamp", "--label", "Title"], deps({ env }))).toBe(0);
    expect(calls[0]?.body).toEqual({ claim: "cl_9", command: { kind: "fill", target: { label: "Title" }, value: "Brass lamp" } });
    expect(out.at(-1)).toBe("ok · New · https://app.example.com/new");
    expect(await main(["page", "click", "r_1", "--label", "A", "--text", "B"], deps({ env }))).toBe(2);
    expect(await run("page", "snapshot", "r_1")).toBe(2); // no claim
  });

  it("passes snapshot options (--usable, --changes, --within) and accepts them in batch", async () => {
    replies.push((c) =>
      c.path === "/api/runs/r_1/page"
        ? { status: 200, body: { url: "https://app.example.com", title: "App", text: '- button "Go" [ref=a1-1-e2]', file: null } }
        : undefined,
    );
    const env = { BATON_HOME: dir, BATON_CLAIM: "cl_9" };
    expect(await main(["page", "snapshot", "r_1"], deps({ env }))).toBe(0);
    expect(calls[0]?.body).toEqual({ claim: "cl_9", command: { kind: "snapshot" } });

    expect(await main(["page", "snapshot", "r_1", "--usable", "--changes", "--within", "a1-1-e2"], deps({ env }))).toBe(0);
    expect(calls[1]?.body).toEqual({
      claim: "cl_9",
      command: { kind: "snapshot", view: "usable", changes: true, within: "a1-1-e2" },
    });

    expect(await main(["page", "snapshot", "r_1", "--within", ""], deps({ env }))).toBe(2);

    const batchJson = JSON.stringify([
      { kind: "snapshot", view: "usable", within: "a1-1-e2" },
      { kind: "snapshot", view: "usable", changes: true },
    ]);
    expect(await main(["page", "batch", "r_1", batchJson], deps({ env }))).toBe(0);
    expect(calls[2]?.body).toEqual({
      claim: "cl_9",
      command: {
        kind: "batch",
        commands: [
          { kind: "snapshot", view: "usable", within: "a1-1-e2" },
          { kind: "snapshot", view: "usable", changes: true },
        ],
      },
    });
  });

  it("filters the list by a status written with a space", async () => {
    replies.push(() => ({ status: 200, body: { runs: [], next: null, total: 0 } }));
    expect(await run("runs", "list", "--status", "needs takeover")).toBe(0);
    expect(calls[0]?.path).toBe("/api/runs?status=needs_takeover");
  });

  it("prints automation stats and validates --days", async () => {
    const body = {
      days: 7,
      windowStart: "2026-11-15T10:00:00.000Z",
      retentionDays: 30,
      automations: [
        {
          automation: "upload-listing",
          since: "2026-11-15T10:00:00.000Z",
          limited: false,
          recorded: 5,
          unrecorded: 0,
          finished: 4,
          withoutHelp: 3,
          byPerson: 1,
          byAgent: 1,
          parked: 0,
          failed: 1,
          medianDurationMs: 95_000,
          waitingMs: 12_000,
        },
      ],
    };
    replies.push(() => ({ status: 200, body }));
    expect(await run("stats", "upload-listing", "--days", "7")).toBe(0);
    expect(calls[0]?.path).toBe("/api/stats/automations?days=7&automation=upload-listing");
    expect(out.join("\n")).toContain("upload-listing");
    expect(out.join("\n")).toContain("3 (75%)");
    expect(out.join("\n")).toContain("1m 35s");

    replies.push(() => ({ status: 200, body }));
    expect(await run("stats", "--json")).toBe(0);
    expect(JSON.parse(out.at(-1) ?? "{}")).toEqual(body);

    expect(await run("stats", "--days", "0")).toBe(2);
    expect(await run("stats", "--days", "91")).toBe(2);
  });

  it("prints one line per takeover in runs show, and 'not recorded' for older runs", async () => {
    replies.push(() => ({
      status: 200,
      body: runDetail("done", {
        stats: {
          spans: [
            {
              kind: "running",
              startedAt: "2026-11-22T10:00:00.000Z",
              endedAt: "2026-11-22T10:01:00.000Z",
              name: null,
              via: null,
              outcome: null,
            },
            {
              kind: "controlled",
              startedAt: "2026-11-22T10:01:00.000Z",
              endedAt: "2026-11-22T10:02:30.000Z",
              name: "agent-1",
              via: "cli",
              outcome: "resumed",
            },
            {
              kind: "controlled",
              startedAt: "2026-11-22T10:02:30.000Z",
              endedAt: "2026-11-22T10:03:00.000Z",
              name: "alex",
              via: "web",
              outcome: "released",
            },
            {
              kind: "controlled",
              startedAt: "2026-11-22T10:03:00.000Z",
              endedAt: "2026-11-22T10:03:20.000Z",
              name: "agent-2",
              via: "remote",
              outcome: null,
            },
            { kind: "controlled", startedAt: "2026-11-22T10:03:20.000Z", endedAt: null, name: "agent-3", via: "cli", outcome: null },
          ],
          totals: { runningMs: 60_000, waitingMs: 0, controlledMs: 140_000, restingMs: 0 },
          counts: { stepsFinished: 2, stepsRetried: 0, pageCommands: {}, pageTextChars: 0 },
        },
      }),
    }));
    expect(await run("runs", "show", "r_1")).toBe(0);
    const shown = out.join("\n");
    expect(shown).toContain("takeover");
    expect(shown).toContain("agent agent-1 (CLI) · 1m 30s · resumed");
    expect(shown).toContain("person alex (web) · 30s · released");
    expect(shown).toContain("agent agent-2 (remote) · 20s\n");
    expect(shown).not.toContain("agent agent-2 (remote) · 20s · in control now");
    expect(shown).toContain("agent agent-3 (CLI) · ");
    expect(shown).toContain("in control now");

    out.length = 0;
    replies.length = 0;
    replies.push(() => ({ status: 200, body: runDetail("done", { stats: null }) }));
    expect(await run("runs", "show", "r_old")).toBe(0);
    expect(out.join("\n")).toContain("not recorded");
  });
});

function defaults() {
  return {
    maxBrowsers: 2,
    displayMode: "auto" as const,
    browserExecutable: null,
    orphanCloseMin: 10,
    manualIdleMin: 30,
    retentionDays: 14,
    auditDays: 365,
    remoteApi: false,
    remoteApiFromInternet: false,
    mcpOverNetwork: false,
    sessionIdleDays: 30,
    sessionMaxDays: 90,
    claimIdleMin: 30,
    linkMinutes: 60,
    linksWithoutSignIn: false,
    agentUploadDir: null,
    idleCloseMin: 15,
    windowSize: "1920,1080",
    runsPerProfile: "one-per-site",
    takeoverTimeoutMin: 30,
    defaultPriority: 0,
    redactSelectors: [],
    agentAccess: "full",
  };
}

describe("start times", () => {
  it("reads --at as a time today (or tomorrow once passed) or a full date", async () => {
    const { parseAt } = await import("./values.ts");
    const now = new Date(2026, 10, 22, 10, 0);
    expect(new Date(parseAt("11:30", now)).getHours()).toBe(11);
    expect(new Date(parseAt("11:30", now)).getDate()).toBe(22);
    expect(new Date(parseAt("09:15", now)).getDate()).toBe(23);
    expect(parseAt("2026-11-23T09:30:00Z", now)).toBe("2026-11-23T09:30:00.000Z");
    expect(() => parseAt("25:00", now)).toThrow(/not a time of day/);
    expect(() => parseAt("soon", now)).toThrow(/HH:MM/);
  });
  it("reads --since as an age back from now or a date", async () => {
    const { parseSince } = await import("./values.ts");
    const now = new Date("2026-11-22T10:00:00Z");
    expect(parseSince("24h", now)).toBe("2026-11-21T10:00:00.000Z");
    expect(parseSince("7d", now)).toBe("2026-11-15T10:00:00.000Z");
    expect(parseSince("30m", now)).toBe("2026-11-22T09:30:00.000Z");
    expect(parseSince("2026-11-20T00:00:00Z", now)).toBe("2026-11-20T00:00:00.000Z");
    expect(() => parseSince("lately", now)).toThrow(/24h/);
  });
});
