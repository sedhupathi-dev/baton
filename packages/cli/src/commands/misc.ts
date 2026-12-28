import { formatTime, printTable } from "../output.ts";
import { UsageError } from "../values.ts";
import { type Command, flag, str } from "./types.ts";

const intOption = (v: string | undefined, what: string) => {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new UsageError(`${what} must be a whole number, got ${v}`);
  return n;
};

export const miscCommands: Command[] = [
  {
    name: ["token", "list"],
    usage: "",
    summary: "API tokens",
    async run(ctx) {
      const tokens = await (await ctx.client()).call("tokens.list");
      if (ctx.json) ctx.io.out(JSON.stringify(tokens));
      else
        printTable(
          ctx.io,
          ["id", "name", "scope", "created", "last used"],
          tokens.map((t) => [t.id, t.name, t.scope, formatTime(t.createdAt), formatTime(t.lastUsedAt)]),
        );
      return 0;
    },
  },
  {
    name: ["token", "create"],
    usage: "<name> [--agent]",
    summary: "Make a token for a script or an agent (shown once)",
    args: ["name"],
    options: { agent: { type: "boolean" } },
    async run(ctx, [tokenName = ""], values) {
      const scope = flag(values.agent) ? ("agent" as const) : ("full" as const);
      const t = await (await ctx.client()).call("tokens.create", { body: { name: tokenName, scope } });
      ctx.io.out(ctx.json ? JSON.stringify(t) : `${t.token}\n(id ${t.id}, scope ${t.scope}; store it now, it isn't shown again)`);
      return 0;
    },
  },
  {
    name: ["token", "revoke"],
    usage: "<id>",
    summary: "Revoke a token",
    args: ["id"],
    async run(ctx, [id = ""]) {
      await (await ctx.client()).call("tokens.revoke", { params: { id } });
      ctx.io.out(ctx.json ? JSON.stringify({ ok: true }) : "Revoked.");
      return 0;
    },
  },
  {
    name: ["events"],
    usage: "[--after <id>] [--limit <n>] [--follow]",
    summary: "What happened recently (runs, takeovers, browsers…); --follow keeps printing new events",
    options: { after: { type: "string" }, limit: { type: "string" }, follow: { type: "boolean", short: "f" } },
    async run(ctx, _p, values) {
      let after = intOption(str(values.after), "--after");
      const limit = intOption(str(values.limit), "--limit");
      const client = await ctx.client();
      const line = (e: { id: number; at: string; type: string; subject: string | null; data: Record<string, unknown> }) =>
        `${e.id}  ${formatTime(e.at)}  ${e.type}  ${e.subject ?? ""}${Object.keys(e.data).length ? `  ${JSON.stringify(e.data)}` : ""}`;
      const query = (from: number | undefined) => ({
        ...(from !== undefined ? { after: from } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      let events = await client.call("events.list", { query: query(after) });
      if (!flag(values.follow)) {
        if (ctx.json) ctx.io.out(JSON.stringify(events));
        else
          printTable(
            ctx.io,
            ["id", "time", "event", "subject", "details"],
            events.map((e) => [
              String(e.id),
              formatTime(e.at),
              e.type,
              e.subject ?? "",
              Object.keys(e.data).length ? JSON.stringify(e.data) : "",
            ]),
            "(no events)",
          );
        return 0;
      }
      // Follow: the recent ones, then each new event as a line (JSON lines with --json), until interrupted.
      for (;;) {
        for (const e of events) {
          ctx.io.out(ctx.json ? JSON.stringify(e) : line(e));
          after = e.id;
        }
        await new Promise((r) => setTimeout(r, 1000));
        if (ctx.signal?.aborted) return 0;
        events = await client.call("events.list", { query: { after: after ?? 0 } });
      }
    },
  },
];
