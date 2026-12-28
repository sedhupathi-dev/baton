import type { LicenceStatus } from "@baton/shared";
import type { CliContext } from "../context.ts";
import { formatTime, printPairs } from "../output.ts";
import { UsageError } from "../values.ts";
import type { Command } from "./types.ts";

/** One line for `baton status`; null when there's no licence. */
export function describeLicence({ state, reason, licence }: LicenceStatus): string | null {
  if (state === "none") return null;
  if (state === "invalid" || !licence) return `invalid: ${reason}`;
  const who = `${licence.plan}, ${licence.holder}`;
  if (state === "valid") return `${who}, until ${formatTime(licence.expiresAt)}`;
  if (state === "grace") return `${who}, ended ${formatTime(licence.expiresAt)}: team features stop ${formatTime(licence.graceEndsAt)}`;
  return `${who}, ended ${formatTime(licence.expiresAt)}: team features are off`;
}

function print(ctx: CliContext, status: LicenceStatus) {
  if (ctx.json) {
    ctx.io.out(JSON.stringify(status));
    return;
  }
  const { state, reason, licence } = status;
  if (state === "none") {
    ctx.io.out("No licence.");
    return;
  }
  printPairs(ctx.io, [
    ["state", state],
    ...(reason ? [["reason", reason] as [string, string]] : []),
    ...(licence
      ? ([
          ["holder", licence.holder],
          ["plan", licence.plan],
          ["seats", String(licence.seats)],
          ["id", licence.id],
          ["issued", formatTime(licence.issuedAt)],
          ["expires", formatTime(licence.expiresAt)],
          ["grace until", formatTime(licence.graceEndsAt)],
        ] as [string, string][])
      : []),
  ]);
}

// Both take `rest` and count themselves: the usual "unexpected …" message would quote a misplaced key.
export const licenceCommands: Command[] = [
  {
    name: ["licence"],
    usage: "",
    summary: "The server's licence: state, holder, seats and dates",
    rest: true,
    async run(ctx, args) {
      if (args.length > 0) throw new UsageError("unknown licence command: use `set` or `remove`");
      print(ctx, await (await ctx.client()).call("licence.get"));
      return 0;
    },
  },
  {
    name: ["licence", "set"],
    usage: "<key | ->",
    summary: "Save a licence key (- reads it from standard input)",
    rest: true,
    async run(ctx, args) {
      const [given, ...more] = args;
      if (given === undefined || more.length > 0) throw new UsageError("give the key as one argument, or - to read it");
      let key = given;
      if (given === "-") {
        if (!ctx.readStdin) throw new UsageError("standard input is not available in this environment");
        key = (await ctx.readStdin()).trim();
        if (!key) throw new UsageError("no key on standard input");
      }
      print(ctx, await (await ctx.client()).call("licence.set", { body: { key } }));
      return 0;
    },
  },
  {
    name: ["licence", "remove"],
    usage: "",
    summary: "Remove the licence",
    async run(ctx) {
      await (await ctx.client()).call("licence.delete");
      ctx.io.out(ctx.json ? JSON.stringify({ ok: true }) : "Removed the licence.");
      return 0;
    },
  },
];
