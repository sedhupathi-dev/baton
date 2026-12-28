import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { AUDIT_EXPORT_PATH, type AuditEntry, AuditFilter, AuditFormat } from "@baton/shared";
import type { CliContext } from "../context.ts";
import { formatTime, printPairs, printTable } from "../output.ts";
import { parseSince, UsageError, validated } from "../values.ts";
import { type Command, str, type Values } from "./types.ts";

const FILTER_USAGE = "[--since <24h|7d|time>] [--until <time>] [--user <name>] [--action <action>] [--target <name or id>]";
const FILTER_OPTIONS = {
  since: { type: "string" },
  until: { type: "string" },
  user: { type: "string" },
  action: { type: "string" },
  target: { type: "string" },
} as const;

function filterOf(values: Values): AuditFilter {
  const since = str(values.since);
  const until = str(values.until);
  const given = {
    from: since === undefined ? undefined : parseSince(since),
    to: until === undefined ? undefined : parseSince(until),
    user: str(values.user),
    action: str(values.action),
    target: str(values.target),
  };
  return validated(AuditFilter, Object.fromEntries(Object.entries(given).filter(([, v]) => v !== undefined)), "filter");
}

/** What a terminal must not be given: line breaks would forge rows, escape codes could rewrite the screen. */
const printable = (s: string) => s.replace(/[\p{Cc}\u2028\u2029]/gu, "�");

const row = (e: AuditEntry) =>
  [String(e.id), formatTime(e.at), e.user ?? "—", e.via, e.action, e.target ?? "—", e.data === "{}" ? "" : e.data].map(printable);

async function list(ctx: CliContext, values: Values): Promise<number> {
  const limit = str(values.limit);
  const before = str(values.before);
  const page = await (await ctx.client()).call("audit.list", {
    query: {
      ...filterOf(values),
      ...(limit === undefined ? {} : { limit: Number(limit) }),
      ...(before === undefined ? {} : { before: Number(before) }),
    },
  });
  if (ctx.json) {
    ctx.io.out(JSON.stringify(page));
    return 0;
  }
  printTable(ctx.io, ["ID", "TIME", "USER", "VIA", "ACTION", "TARGET", "DETAILS"], page.entries.map(row), "No entries.");
  if (page.next !== null) ctx.io.out(`Older entries: --before ${page.next}`);
  return 0;
}

const LIST_OPTIONS = { ...FILTER_OPTIONS, limit: { type: "string" }, before: { type: "string" } } as const;
const LIST_USAGE = `${FILTER_USAGE} [--limit <n>] [--before <id>]`;
const LIST_SUMMARY = "The audit log, newest first (admin, team licence)";

export const auditCommands: Command[] = [
  // `rest` so that a mistyped subcommand is named as one.
  {
    name: ["audit"],
    usage: LIST_USAGE,
    summary: LIST_SUMMARY,
    options: LIST_OPTIONS,
    rest: true,
    async run(ctx, rest, values) {
      if (rest.length > 0) throw new UsageError(`unknown audit command: use list, export or check`);
      return list(ctx, values);
    },
  },
  {
    name: ["audit", "list"],
    usage: LIST_USAGE,
    summary: LIST_SUMMARY,
    options: LIST_OPTIONS,
    run: (ctx, _positionals, values) => list(ctx, values),
  },
  {
    name: ["audit", "export"],
    usage: `[--format <jsonl|csv>] [--out <file>] ${FILTER_USAGE}`,
    summary: "Write the audit log as JSON lines (to check) or CSV (for a spreadsheet), oldest first",
    options: { ...FILTER_OPTIONS, format: { type: "string" }, out: { type: "string" } },
    async run(ctx, _positionals, values) {
      const format = validated(AuditFormat, str(values.format) ?? "jsonl", "format (jsonl or csv)");
      const query = new URLSearchParams({ format, ...(filterOf(values) as Record<string, string>) });
      const { data } = await (await ctx.client()).fetchFile(`${AUDIT_EXPORT_PATH}?${query}`);
      const out = str(values.out);
      if (out === undefined) {
        // `out` ends the line itself.
        ctx.io.out(new TextDecoder().decode(data).replace(/\n$/, ""));
        return 0;
      }
      const path = resolve(out);
      // Only the owner can read it, and nothing that's there is overwritten.
      await writeFile(path, data, { mode: 0o600, flag: "wx" });
      ctx.io.out(ctx.json ? JSON.stringify({ file: path, bytes: data.length }) : `Wrote ${path}.`);
      return 0;
    },
  },
  {
    name: ["audit", "check"],
    usage: "",
    summary: "Check that no entry was changed or removed afterwards, and print the last hash",
    async run(ctx) {
      const result = await (await ctx.client()).call("audit.check");
      if (ctx.json) ctx.io.out(JSON.stringify(result));
      else if (result.broken) ctx.io.out(`The audit log is broken at entry ${result.broken.id}: ${result.broken.reason}.`);
      else
        printPairs(ctx.io, [
          ["entries", result.firstId === null ? "none" : `${result.entries} (${result.firstId} to ${result.lastId})`],
          ...(result.cutThrough === null ? [] : ([["removed by age", `up to entry ${result.cutThrough}`]] as [string, string][])),
          ["last hash", result.lastHash ?? "none"],
          ["result", "no entry was changed or removed (keep the last hash elsewhere to be sure of that)"],
        ]);
      return result.ok ? 0 : 1;
    },
  },
];
