import { ChannelAdd, ChannelEvent, ChannelKind, type ChannelSummary, DEFAULT_CHANNEL_EVENTS, MailSecurity } from "@baton/shared";
import type { CliContext } from "../context.ts";
import { formatTime, printTable } from "../output.ts";
import { UsageError, validated } from "../values.ts";
import { type Command, flag, str, strs, type Values } from "./types.ts";

/** A webhook address or a password: never an argument, which would stay in the shell's history. */
async function hidden(ctx: CliContext, values: Values, what: string): Promise<string> {
  let value: string;
  if (flag(values.stdin)) {
    if (!ctx.readStdin) throw new UsageError("--stdin is not available in this environment");
    value = (await ctx.readStdin()).replace(/\r?\n$/, "");
  } else {
    if (!ctx.interactive) throw new UsageError(`pass the ${what} on stdin with --stdin (or run in a terminal to be asked)`);
    value = await ctx.prompter.askHidden(`${what[0]?.toUpperCase()}${what.slice(1)}:`);
  }
  if (value === "") throw new UsageError(`the ${what} is empty`);
  return value;
}

const MAIL_OPTIONS = ["host", "port", "security", "user", "from", "to"] as const;

async function mailOf(ctx: CliContext, values: Values) {
  const user = str(values.user);
  const port = str(values.port);
  const host = str(values.host);
  const from = str(values.from);
  const to = strs(values.to);
  if (!host || !from || !to) throw new UsageError("an email channel needs --host, --from and --to");
  if (port !== undefined && !/^\d{1,5}$/.test(port)) throw new UsageError("--port is a number");
  return {
    host,
    security: validated(MailSecurity, str(values.security) ?? (port === "465" ? "tls" : "starttls"), "--security"),
    ...(port !== undefined ? { port: Number(port) } : {}),
    from,
    to,
    ...(user !== undefined ? { user, password: await hidden(ctx, values, "mail password") } : {}),
  };
}

const where = (c: ChannelSummary) => (c.email ? c.email.to.join(", ") : (c.webhookHost ?? ""));
const scope = (c: ChannelSummary) =>
  [...c.groups.map((g) => `group ${g}`), ...c.profiles.map((p) => `profile ${p}`)].join(", ") ||
  (c.limited ? "no run (deleted)" : "every run");
const state = (c: ChannelSummary) => {
  if (c.paused) return c.paused.why === "failures" ? "paused after failures" : "paused";
  return c.failures > 0 ? `failing (${c.failures})` : "on";
};

async function pause(ctx: CliContext, name: string, paused: boolean): Promise<number> {
  const channel = await (await ctx.client()).call("channels.change", { params: { name }, body: { paused } });
  ctx.io.out(ctx.json ? JSON.stringify(channel) : `${paused ? "Paused" : "Resumed"} ${name}.`);
  return 0;
}

export const channelCommands: Command[] = [
  {
    name: ["channel", "add"],
    usage:
      "<name> --kind slack|teams|email [--on <event,...>] [--group <g>]... [--profile <p>]... [--takeover-link] [--stdin] [--host <h> --from <a> --to <a>... --port <n> --security starttls|tls --user <u>]",
    summary:
      "Send messages about runs to Slack, Teams or email (team licence; asks for the webhook address or mail password; --takeover-link needs publicUrl)",
    args: ["name"],
    options: {
      kind: { type: "string" },
      on: { type: "string" },
      group: { type: "string", multiple: true },
      profile: { type: "string", multiple: true },
      "takeover-link": { type: "boolean" },
      stdin: { type: "boolean" },
      host: { type: "string" },
      port: { type: "string" },
      security: { type: "string" },
      user: { type: "string" },
      from: { type: "string" },
      to: { type: "string", multiple: true },
    },
    async run(ctx, [name = ""], values) {
      const kind = validated(ChannelKind, str(values.kind) ?? "", "--kind (slack, teams or email)");
      const on = str(values.on);
      const events = on === undefined ? DEFAULT_CHANNEL_EVENTS : on.split(",").map((e) => validated(ChannelEvent, e.trim(), "--on event"));
      if (kind !== "email" && MAIL_OPTIONS.some((o) => values[o] !== undefined))
        throw new UsageError(`--${MAIL_OPTIONS.find((o) => values[o] !== undefined)} is only for an email channel`);
      const to = kind === "email" ? { email: await mailOf(ctx, values) } : { webhook: await hidden(ctx, values, "webhook address") };
      const body = validated(
        ChannelAdd,
        {
          name,
          kind,
          events,
          groups: strs(values.group) ?? [],
          profiles: strs(values.profile) ?? [],
          takeoverLink: flag(values["takeover-link"]),
          ...to,
        },
        "channel",
      );
      const channel = await (await ctx.client()).call("channels.add", { body });
      ctx.io.out(ctx.json ? JSON.stringify(channel) : `Added ${channel.name}. Try it with \`baton channel test ${channel.name}\`.`);
      return 0;
    },
  },
  {
    name: ["channel", "list"],
    usage: "",
    summary: "Channels, and whether their messages arrive (admin only)",
    async run(ctx) {
      const channels = await (await ctx.client()).call("channels.list");
      if (ctx.json) ctx.io.out(JSON.stringify(channels));
      else {
        printTable(
          ctx.io,
          ["name", "kind", "to", "on", "for", "state", "last sent"],
          channels.map((c) => [
            c.name,
            c.takeoverLink ? `${c.kind} (takeover links)` : c.kind,
            where(c),
            c.events.join(","),
            scope(c),
            state(c),
            formatTime(c.lastSentAt),
          ]),
          "(no channels)",
        );
        for (const c of channels) if (c.lastError) ctx.io.out(`${c.name}: last failure: ${c.lastError}`);
      }
      return 0;
    },
  },
  {
    name: ["channel", "test"],
    usage: "<name>",
    summary: "Send a test message now",
    args: ["name"],
    async run(ctx, [name = ""]) {
      const result = await (await ctx.client()).call("channels.test", { params: { name } });
      if (ctx.json) ctx.io.out(JSON.stringify(result));
      else if (result.ok) ctx.io.out("Sent.");
      else ctx.io.err(`Not sent: ${result.error}`);
      return result.ok ? 0 : 1;
    },
  },
  {
    name: ["channel", "pause"],
    usage: "<name>",
    summary: "Send nothing to a channel until it's resumed",
    args: ["name"],
    run: (ctx, [name = ""]) => pause(ctx, name, true),
  },
  {
    name: ["channel", "resume"],
    usage: "<name>",
    summary: "Resume a paused channel",
    args: ["name"],
    run: (ctx, [name = ""]) => pause(ctx, name, false),
  },
  {
    name: ["channel", "remove"],
    usage: "<name>",
    summary: "Remove a channel and its stored address or password",
    args: ["name"],
    async run(ctx, [name = ""]) {
      await (await ctx.client()).call("channels.remove", { params: { name } });
      ctx.io.out(ctx.json ? JSON.stringify({ ok: true }) : "Removed.");
      return 0;
    },
  },
];
