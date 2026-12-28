import { type AutomationStats, Name, percentOf } from "@baton/shared";
import { formatDurationMs, printTable } from "../output.ts";
import { UsageError, validated } from "../values.ts";
import { type Command, str } from "./types.ts";

function parseDays(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 90) throw new UsageError("--days must be a whole number from 1 to 90");
  return n;
}

function formatDay(iso: string): string {
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

function statsRow(a: AutomationStats, days: number): string[] {
  const windowLabel = a.limited ? `since ${formatDay(a.since)}` : `last ${days}d`;
  if (a.recorded === 0 && a.unrecorded > 0) {
    return [a.automation, windowLabel, "not recorded", "—", "—", "—", "—", "—", "—", "—"];
  }
  const withoutHelp = a.finished > 0 ? `${a.withoutHelp} (${percentOf(a.withoutHelp, a.finished)}%)` : "—";
  const median = a.medianDurationMs === null ? "—" : formatDurationMs(a.medianDurationMs);
  return [
    a.automation,
    windowLabel,
    String(a.finished),
    withoutHelp,
    String(a.byPerson),
    String(a.byAgent),
    String(a.parked),
    String(a.failed),
    median,
    formatDurationMs(a.waitingMs),
  ];
}

export const statsCommands: Command[] = [
  {
    name: ["stats"],
    usage: "[<automation>] [--days <n>]",
    summary: "Per-automation run statistics over the last 1–90 days (default 30)",
    options: { days: { type: "string" } },
    rest: true,
    async run(ctx, args, values) {
      if (args.length > 1) throw new UsageError(`unexpected ${args.slice(1).join(" ")}`);
      const automation = args[0] !== undefined ? validated(Name, args[0], "automation name") : undefined;
      const days = parseDays(str(values.days));
      const res = await (await ctx.client()).call("stats.automations", {
        query: {
          ...(days !== undefined ? { days } : {}),
          ...(automation !== undefined ? { automation } : {}),
        },
      });
      if (ctx.json) {
        ctx.io.out(JSON.stringify(res));
        return 0;
      }
      printTable(
        ctx.io,
        ["automation", "window", "finished", "without help", "person", "agent", "parked", "failed", "median", "waiting"],
        res.automations.map((a) => statsRow(a, res.days)),
        automation ? `(no stats for ${automation})` : "(no automations)",
      );
      return 0;
    },
  },
];
