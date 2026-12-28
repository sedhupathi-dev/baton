import { GlobalOverrides, type ProfileDetail, type Settings } from "@baton/shared";
import { formatTime, printPairs, printTable, show } from "../output.ts";
import { parseAssignments, validated } from "../values.ts";
import type { Command } from "./types.ts";

const printSettings = (ctx: Parameters<Command["run"]>[0], s: Settings) => {
  if (ctx.json) return ctx.io.out(JSON.stringify(s));
  printTable(
    ctx.io,
    ["setting", "value", "set here"],
    Object.entries(s.effective).map(([k, v]) => [k, show(v), k in s.stored ? "yes" : "default"]),
  );
};

export const settingsCommands: Command[] = [
  {
    name: ["config", "get"],
    usage: "",
    summary: "Global settings and their values",
    async run(ctx) {
      printSettings(ctx, await (await ctx.client()).call("settings.get"));
      return 0;
    },
  },
  {
    name: ["config", "set"],
    usage: "<key=value>...",
    summary: "Change global settings (e.g. maxBrowsers=3)",
    rest: true,
    minRest: 1,
    async run(ctx, rest) {
      const set = validated(GlobalOverrides, parseAssignments(rest), "settings");
      printSettings(ctx, await (await ctx.client()).call("settings.patch", { body: { set } }));
      return 0;
    },
  },
  {
    name: ["config", "unset"],
    usage: "<key>...",
    summary: "Go back to the default for these global settings",
    rest: true,
    minRest: 1,
    async run(ctx, rest) {
      printSettings(ctx, await (await ctx.client()).call("settings.patch", { body: { unset: rest } }));
      return 0;
    },
  },
];

export function printProfile(ctx: Parameters<Command["run"]>[0], p: ProfileDetail) {
  if (ctx.json) return ctx.io.out(JSON.stringify(p));
  printPairs(ctx.io, [
    ["profile", p.name],
    ["group", p.group],
    ["created", formatTime(p.createdAt)],
    ["browser", p.browser ? `${p.browser.state}, pid ${p.browser.pid ?? "—"}, ${p.browser.holders.length} holder(s)` : "closed"],
  ]);
  ctx.io.out("");
  printTable(
    ctx.io,
    ["setting", "value", "from"],
    Object.entries(p.effective).map(([k, r]) => [k, show(r.value), r.source]),
  );
}
