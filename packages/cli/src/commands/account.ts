import { hostname } from "node:os";
import { ApiError, type ConcreteDisplayMode, createClient, type DiskUse, type DisplayMode, formatBytes, type Status } from "@baton/shared";
import { removeCliConfig, writeCliConfig } from "@baton/shared/cli-config";
import { formatTime, printPairs } from "../output.ts";
import { UsageError } from "../values.ts";
import { describeLicence } from "./licence.ts";
import { type Command, str } from "./types.ts";

const DISPLAY_LABELS: Record<ConcreteDisplayMode, string> = {
  xvfb: "virtual screen (xvfb)",
  window: "normal window",
  headless: "headless",
};

export function describeDisplay(d: Status["display"], mode: DisplayMode = "auto"): string {
  const resolved = mode === "auto" ? d.auto : mode;
  const unavailable = d.available[resolved] ? "" : ", unavailable";
  return mode === "auto" ? `auto (${DISPLAY_LABELS[resolved]}${unavailable})` : `${DISPLAY_LABELS[resolved]}${unavailable}`;
}

export function describeMachine(m: Status["machine"]): string {
  if (!m) return "unknown (can't read this machine's load)";
  const memUsed = Math.round(((m.memoryTotalMb - m.memoryAvailableMb) / m.memoryTotalMb) * 100);
  return `CPU ${m.cpuPercent}% · memory ${memUsed}% used (${m.memoryAvailableMb} MB free) · load ${m.load1} / ${m.load5} / ${m.load15} on ${m.cpus} threads`;
}

/** `1 running · 1 waiting for a takeover · 3 queued (next 2026-11-26 15:30)`, leaving out the zeros. */
export function describeRuns(r: Status["runs"], now = new Date()): string {
  const parts = [
    r.running && `${r.running} running`,
    r.needsTakeover && `${r.needsTakeover} waiting for a takeover`,
    r.resting && `${r.resting} resting`,
    r.queued && `${r.queued} queued`,
  ].filter(Boolean);
  if (parts.length === 0) return "none under way";
  const next = r.nextStartAt && (Date.parse(r.nextStartAt) <= now.getTime() ? "due now" : `next ${formatTime(r.nextStartAt)}`);
  return `${parts.join(" · ")}${next ? ` (${next})` : ""}`;
}

/** `3.2 GB used (profiles 2.9 GB, runs 210 MB, other 90 MB), 75 GB free`: the two largest parts, then the rest. */
export function describeDisk(d: DiskUse | null): string {
  if (!d) return "unknown (the server couldn't say)";
  const largest = Object.entries(d.parts)
    .filter(([name]) => name !== "other")
    .sort(([, a], [, b]) => b - a)
    .slice(0, 2);
  const rest = d.total - largest.reduce((sum, [, bytes]) => sum + bytes, 0);
  const parts = [...largest, ["other", rest] as const].filter(([, bytes]) => bytes > 0);
  const detail = parts.map(([name, bytes]) => `${name} ${formatBytes(bytes)}`).join(", ");
  return `${formatBytes(d.total)} used${detail ? ` (${detail})` : ""}, ${formatBytes(d.free)} free`;
}

export const accountCommands: Command[] = [
  {
    name: ["login"],
    usage: "--url <url> [--user <name>] [--name <token name>]",
    summary: "Sign in to a baton server on another machine (its remote API must be on); not needed on the server itself",
    options: { url: { type: "string" }, user: { type: "string" }, name: { type: "string" } },
    async run(ctx, _p, values) {
      const saved = await ctx.config();
      const url = str(values.url) ?? ctx.env.BATON_URL ?? saved?.url;
      if (!url) throw new UsageError("say which server with --url http://<host>:4700 (on the server itself, no login is needed)");
      if (!ctx.interactive)
        throw new UsageError("login asks for the password; run it in a terminal (scripts use BATON_URL and BATON_TOKEN)");
      let user = str(values.user);
      const password = await ctx.prompter.askHidden(`Password for ${user ? `${user} at ` : ""}${url}:`);
      const client = createClient({ url, ...(ctx.fetch ? { fetch: ctx.fetch } : {}) });
      const signIn = () =>
        client.call("tokens.create", { body: { name: str(values.name) ?? `cli@${hostname()}`, password, ...(user ? { user } : {}) } });
      const created = await signIn().catch(async (e: unknown) => {
        // With more than one user the server has to be told who this is.
        if (!(e instanceof ApiError && (e.details as { needsName?: boolean } | undefined)?.needsName)) throw e;
        user = (await ctx.prompter.ask("Your user name:")).trim();
        return signIn();
      });
      await writeCliConfig({ url, token: created.token, tokenId: created.id }, ctx.configPath);
      ctx.io.out(ctx.json ? JSON.stringify({ url, tokenId: created.id }) : `Signed in to ${url}.`);
      return 0;
    },
  },
  {
    name: ["logout"],
    usage: "",
    summary: "Revoke this CLI's token and forget it",
    async run(ctx) {
      const saved = await ctx.config();
      if (saved?.tokenId) {
        await (await ctx.client()).call("tokens.revoke", { params: { id: saved.tokenId } }).catch(() => undefined);
      }
      await removeCliConfig(ctx.configPath);
      ctx.io.out(ctx.json ? JSON.stringify({ ok: true }) : "Signed out.");
      return 0;
    },
  },
  {
    name: ["status"],
    usage: "",
    summary: "Server version, browsers in use, runs under way, machine load, disk use",
    async run(ctx) {
      const client = await ctx.client();
      const s = await client.call("status");
      // Extra: without them (an older server, a file it can't read) the rest of the status still prints.
      const [disk, settings, licence] = await Promise.all([
        client.call("disk").catch(() => null),
        client.call("settings.get").catch(() => null),
        client.call("licence.get").catch(() => null),
      ]);
      const licenceLine = licence && describeLicence(licence);
      if (ctx.json) ctx.io.out(JSON.stringify({ ...s, disk, ...(licenceLine ? { licence } : {}) }));
      else
        printPairs(ctx.io, [
          ["version", s.version],
          ["browsers", `${s.browsers.open} of ${s.browsers.max} in use${s.browsers.open > s.browsers.max ? " (over the limit)" : ""}`],
          ["display", describeDisplay(s.display, settings?.effective.displayMode)],
          ["runs", describeRuns(s.runs)],
          ...(s.mcpOverNetwork === undefined
            ? []
            : [["MCP over the network", s.mcpOverNetwork ? "on (/api/mcp, agent tokens)" : "off"] as [string, string]]),
          ["machine", describeMachine(s.machine)],
          ["disk", describeDisk(disk)],
          ...(licenceLine ? [["licence", licenceLine] as [string, string]] : []),
        ]);
      return 0;
    },
  },
];
