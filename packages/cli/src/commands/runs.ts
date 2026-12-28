import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  type Automation,
  isUnfinishedRun,
  type LogLine,
  Name,
  Pace,
  type Run,
  type RunDetail,
  type RunStatus,
  RunStatus as RunStatusSchema,
} from "@baton/shared";
import { readAllStdin } from "@baton/shared/terminal";
import type { CliContext } from "../context.ts";
import { formatDurationMs, formatTime, printPairs, printTable } from "../output.ts";
import { parseAt, parseSince, UsageError, validated } from "../values.ts";
import { runHooksOf } from "./hooks.ts";
import { type Command, flag, type OptionValue, str } from "./types.ts";

/** Exit code when a run (`baton run --wait`) stopped for a takeover. */
export const EXIT_NEEDS_TAKEOVER = 4;
const POLL_MS = 1000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const name = (value: string | undefined, what: string) => validated(Name, value, what);
const STATUS_WORDS: Record<RunStatus, string> = {
  queued: "queued",
  running: "running",
  resting: "resting",
  needs_takeover: "needs takeover",
  parked: "parked",
  done: "done",
  failed: "failed",
  stopped: "stopped",
};

/** `--input` as JSON text, `@file.json`, or `-` for stdin. */
async function readInput(value: string | undefined): Promise<unknown> {
  if (value === undefined) return {};
  const text = value === "-" ? await readAllStdin() : value.startsWith("@") ? await readFile(value.slice(1), "utf8") : value;
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new UsageError(`--input is not valid JSON: ${(e as Error).message}`);
  }
}

const where = (r: Run) =>
  r.atEnd
    ? "after the last item"
    : [r.step ?? "", r.item ? ` (item ${Math.min(r.item.index + 1, r.item.total)} of ${r.item.total})` : ""].join("");

/** What a run is doing or waiting for, in one cell. */
const doing = (r: Run) =>
  r.status === "queued"
    ? (r.waitingFor ?? "about to start")
    : r.status === "resting"
      ? `resting until ${formatTime(r.notBefore)}`
      : r.waitingFor
        ? `${where(r)} · ${r.waitingFor}`
        : where(r);

const runRow = (r: Run) => [r.id, r.automation, r.profile, STATUS_WORDS[r.status], String(r.priority), doing(r), formatTime(r.createdAt)];

export function printRunDetail(ctx: CliContext, r: RunDetail) {
  if (ctx.json) return ctx.io.out(JSON.stringify(r));
  const pairs: [string, string][] = [
    ["run", r.id],
    ["automation", r.automation],
    ["profile", r.profile],
    ["status", STATUS_WORDS[r.status]],
    ["step", where(r) || "—"],
    ["priority", String(r.priority)],
    ["pace", r.pace],
    ["queued", formatTime(r.createdAt)],
    ["started", formatTime(r.startedAt)],
    ["ended", formatTime(r.endedAt)],
  ];
  if (r.controller) pairs.push(["controlled by", `${r.controller.name} (${r.controller.via}) since ${formatTime(r.controller.since)}`]);
  if (r.waitingFor) pairs.push(["waiting for", r.waitingFor]);
  if (r.solveCheck) pairs.push(["resumes by itself", SOLVE_WORDS[r.solveCheck.state](r.solveCheck.resumesAt)]);
  if (r.notBefore && (r.status === "queued" || r.status === "resting"))
    pairs.push([r.status === "resting" ? "resting until" : "starts at", formatTime(r.notBefore)]);
  if (r.atEnd) pairs.push(["at the end", "all done; waiting for a takeover (resume finishes it)"]);
  else if (r.handoverAtEnd && isUnfinishedRun(r.status)) pairs.push(["at the end", "waits for a takeover before it finishes"]);
  if (r.reason) pairs.push(["reason", r.reason]);
  if (r.error?.url) pairs.push(["page", r.error.url]);
  if (r.unfinishedStep) pairs.push(["unfinished step", r.unfinishedStep]);
  if (r.result !== null) pairs.push(["result", JSON.stringify(r.result)]);
  if (r.files.length) pairs.push(["files", r.files.map((f) => f.name).join(", ")]);
  if (r.stats === null) {
    pairs.push(["stats", "not recorded"]);
  } else {
    const now = Date.now();
    const takeovers = r.stats.spans.filter((s) => s.kind === "controlled");
    for (const s of takeovers) {
      const role = s.via === "web" ? "person" : "agent";
      const via = s.via === "cli" ? "CLI" : (s.via ?? "unknown");
      const ms = Math.max(0, (s.endedAt ? Date.parse(s.endedAt) : now) - Date.parse(s.startedAt));
      const outcome = s.endedAt === null ? "in control now" : s.outcome === "taken" ? "taken over" : s.outcome;
      pairs.push(["takeover", `${role} ${s.name ?? "unknown"} (${via}) · ${formatDurationMs(ms)}${outcome ? ` · ${outcome}` : ""}`]);
    }
  }
  printPairs(ctx.io, pairs);
}

/** A waiting run that resumes once its `until` check passes, in words for `runs show`. */
const SOLVE_WORDS: Record<NonNullable<RunDetail["solveCheck"]>["state"], (at: string | null) => string> = {
  watching: () => "when its check passes (checked every 2 s)",
  paused: () => "not while you hold it: resume it yourself, or release it so baton checks again",
  solved: (at) => `the check passed; resuming at ${formatTime(at)}`,
};

function printAutomation(ctx: CliContext, a: Automation) {
  if (ctx.json) return ctx.io.out(JSON.stringify(a));
  const pairs: [string, string][] = [
    ["automation", a.name],
    ["file", a.path],
    ["read", formatTime(a.loadedAt)],
  ];
  if (a.error) pairs.push(["error", a.error]);
  if (a.info) {
    if (a.info.describe) pairs.push(["about", a.info.describe]);
    if (a.info.sites.length) pairs.push(["sites", a.info.sites.join(", ")]);
    pairs.push(["per item", a.info.items ? "yes" : "no"]);
    pairs.push(["steps", a.info.steps.map((s) => `${s.name}${s.once ? " (once)" : ""}`).join(" → ")]);
    if (a.info.screens.length)
      pairs.push([
        "screens",
        a.info.screens.map((x) => `${x.name} (${x.kind === "close" ? "close" : "hand over"}: ${x.describe})`).join("; "),
      ]);
    pairs.push(["pace", a.info.pace]);
    if (!a.info.networkRetry) pairs.push(["dropped connection", "stops for a takeover (network: false)"]);
  }
  printPairs(ctx.io, pairs);
}

const logText = (l: LogLine) =>
  `${formatTime(l.at)} ${l.level.padEnd(5)} ${l.step ? `[${l.step}${l.item !== null ? ` #${l.item + 1}` : ""}] ` : ""}${l.message}`;

/** Prints log lines from `after` on; with `follow`, keeps going until the run has ended. */
async function printLog(ctx: CliContext, id: string, follow: boolean) {
  const client = await ctx.client();
  let after = 0;
  for (;;) {
    const page = await client.call("runs.log", { params: { id }, query: { after } });
    for (const l of page.lines) ctx.io.out(ctx.json ? JSON.stringify(l) : logText(l));
    after = page.next;
    if (!follow || page.ended) return;
    await sleep(POLL_MS);
  }
}

function priorityOf(value: OptionValue): number | undefined {
  const text = str(value);
  if (text === undefined) return undefined;
  const n = Number(text);
  if (!Number.isInteger(n) || n < -100 || n > 100)
    throw new UsageError("--priority is a whole number from -100 to 100 (higher runs first)");
  return n;
}

const exitFor = (status: RunStatus) => (status === "done" ? 0 : status === "needs_takeover" ? EXIT_NEEDS_TAKEOVER : 1);

export const runCommands: Command[] = [
  {
    name: ["automation", "add"],
    usage: "<file>",
    summary: "Register an automation file (a path on the server's machine)",
    args: ["file"],
    async run(ctx, [file]) {
      if (!file) throw new UsageError("give the automation file");
      printAutomation(ctx, await (await ctx.client()).call("automations.add", { body: { path: resolve(file) } }));
      return 0;
    },
  },
  {
    name: ["automation", "list"],
    usage: "",
    summary: "Registered automations",
    async run(ctx) {
      const all = await (await ctx.client()).call("automations.list");
      if (ctx.json) ctx.io.out(JSON.stringify(all));
      else
        printTable(
          ctx.io,
          ["automation", "steps", "file", "problem"],
          all.map((a) => [a.name, String(a.info?.steps.length ?? "—"), a.path, a.error ?? ""]),
          "(no automations; add one with `baton automation add <file>`)",
        );
      return 0;
    },
  },
  {
    name: ["automation", "show"],
    usage: "<name>",
    summary: "One automation: its file and steps",
    args: ["name"],
    async run(ctx, [n]) {
      printAutomation(ctx, await (await ctx.client()).call("automations.get", { params: { name: name(n, "automation name") } }));
      return 0;
    },
  },
  {
    name: ["automation", "reload"],
    usage: "<name>",
    summary: "Read the automation's file again",
    args: ["name"],
    async run(ctx, [n]) {
      printAutomation(ctx, await (await ctx.client()).call("automations.reload", { params: { name: name(n, "automation name") } }));
      return 0;
    },
  },
  {
    name: ["automation", "remove"],
    usage: "<name>",
    summary: "Forget an automation (its file stays)",
    args: ["name"],
    async run(ctx, [n]) {
      await (await ctx.client()).call("automations.delete", { params: { name: name(n, "automation name") } });
      ctx.io.out(ctx.json ? JSON.stringify({ ok: true }) : `Removed ${n}.`);
      return 0;
    },
  },
  {
    name: ["run"],
    usage:
      "<automation> --profile <name> [--input <json>|@file|-] [--request-key <key>] [--priority <n>] [--at <HH:MM|time>] [--pace brisk|normal|careful] [--wait] [--handover-at-end] [--hook-cmd <cmd>] [--hook-url <url>] [--hook-on <events>] [--no-default-hooks]",
    summary:
      "Queue a run; --wait follows it until it ends (exit 0 done, 4 needs takeover, 1 otherwise); --handover-at-end waits for a takeover on its last page instead of finishing",
    options: {
      profile: { type: "string", short: "p" },
      input: { type: "string", short: "i" },
      "request-key": { type: "string" },
      wait: { type: "boolean", short: "w" },
      priority: { type: "string" },
      at: { type: "string" },
      pace: { type: "string" },
      "handover-at-end": { type: "boolean" },
      "hook-cmd": { type: "string" },
      "hook-url": { type: "string" },
      "hook-on": { type: "string" },
      "no-default-hooks": { type: "boolean" },
    },
    args: ["automation"],
    async run(ctx, [automation], values) {
      const profile = str(values.profile);
      if (!profile) throw new UsageError("say which profile with --profile <name>");
      const client = await ctx.client();
      const input = await readInput(str(values.input));
      const hooks = runHooksOf(values);
      const requestKey = str(values["request-key"]);
      let run = await client.call("runs.start", {
        body: {
          automation: name(automation, "automation name"),
          profile: name(profile, "profile name"),
          input,
          ...(requestKey ? { requestKey } : {}),
          ...(hooks.length ? { hooks } : {}),
          ...(priorityOf(values.priority) !== undefined ? { priority: priorityOf(values.priority) } : {}),
          ...(str(values.at) ? { notBefore: parseAt(str(values.at) ?? "") } : {}),
          ...(str(values.pace) ? { pace: validated(Pace, str(values.pace) ?? "", "--pace") } : {}),
          ...(flag(values["no-default-hooks"]) ? { noDefaultHooks: true } : {}),
          ...(flag(values["handover-at-end"]) ? { handoverAtEnd: true } : {}),
        },
      });
      if (!flag(values.wait)) {
        if (ctx.json) ctx.io.out(JSON.stringify(run));
        else ctx.io.out(`${run.id} ${STATUS_WORDS[run.status]}. Follow it with \`baton runs log ${run.id} --follow\`.`);
        return 0;
      }
      if (!ctx.json) ctx.io.err(`${run.id} ${STATUS_WORDS[run.status]}…`);
      while (run.status === "queued" || run.status === "running") {
        await sleep(POLL_MS);
        run = await client.call("runs.get", { params: { id: run.id } });
      }
      printRunDetail(ctx, run);
      return exitFor(run.status);
    },
  },
  {
    name: ["runs", "list"],
    usage:
      "[--status <status>] [--active] [--automation <name>] [--profile <name>] [--since <24h|7d|time>] [--limit <n>] [--before <run id>]",
    summary: "Runs, newest first, a page at a time (--before <id> as printed for the next page)",
    options: {
      status: { type: "string" },
      active: { type: "boolean" },
      automation: { type: "string" },
      profile: { type: "string" },
      since: { type: "string" },
      limit: { type: "string" },
      before: { type: "string" },
    },
    async run(ctx, _args, values) {
      const statusText = str(values.status)?.replace(/ /g, "_");
      const limitText = str(values.limit);
      const page = await (await ctx.client()).call("runs.list", {
        query: {
          ...(statusText ? { status: validated(RunStatusSchema, statusText, "status") } : {}),
          ...(str(values.automation) ? { automation: name(str(values.automation), "automation name") } : {}),
          ...(str(values.profile) ? { profile: name(str(values.profile), "profile name") } : {}),
          ...(flag(values.active) ? { active: true } : {}),
          ...(str(values.since) ? { since: parseSince(str(values.since) ?? "") } : {}),
          ...(limitText ? { limit: Number.parseInt(limitText, 10) } : {}),
          ...(str(values.before) ? { before: str(values.before) } : {}),
        },
      });
      if (ctx.json) ctx.io.out(JSON.stringify(page));
      else {
        printTable(ctx.io, ["run", "automation", "profile", "status", "priority", "doing", "queued"], page.runs.map(runRow), "(no runs)");
        if (page.next) ctx.io.err(`${page.runs.length} of ${page.total}; next page: --before ${page.next}`);
      }
      return 0;
    },
  },
  {
    name: ["runs", "priority"],
    usage: "<id> <n>",
    summary: "Change a queued or resting run's priority (higher runs first, -100 to 100)",
    args: ["id", "n"],
    async run(ctx, [id, n]) {
      printRunDetail(
        ctx,
        await (await ctx.client()).call("runs.patch", { params: { id: id ?? "" }, body: { priority: priorityOf(n) ?? 0 } }),
      );
      return 0;
    },
  },
  {
    name: ["runs", "show"],
    usage: "<id>",
    summary: "One run: status, where it stopped and why, its files",
    args: ["id"],
    async run(ctx, [id]) {
      printRunDetail(ctx, await (await ctx.client()).call("runs.get", { params: { id: id ?? "" } }));
      return 0;
    },
  },
  {
    name: ["runs", "log"],
    usage: "<id> [--follow]",
    summary: "A run's log; --follow keeps printing until it ends",
    options: { follow: { type: "boolean", short: "f" } },
    args: ["id"],
    async run(ctx, [id], values) {
      await printLog(ctx, id ?? "", flag(values.follow));
      return 0;
    },
  },
  {
    name: ["runs", "stop"],
    usage: "<id>",
    summary: "Stop a queued, running or waiting run",
    args: ["id"],
    async run(ctx, [id]) {
      const run = await (await ctx.client()).call("runs.stop", { params: { id: id ?? "" } });
      if (ctx.json) ctx.io.out(JSON.stringify(run));
      else ctx.io.out(`${run.id} ${STATUS_WORDS[run.status]}.`);
      return isUnfinishedRun(run.status) ? 1 : 0;
    },
  },
];
