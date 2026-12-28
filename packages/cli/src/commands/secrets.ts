import { SecretName, type SecretSummary } from "@baton/shared";
import { formatTime, printTable } from "../output.ts";
import { UsageError, validated } from "../values.ts";
import { type Command, flag, str, strs } from "./types.ts";

function scopeOf(values: Record<string, string | boolean | Array<string | boolean> | undefined>) {
  const group = str(values.group);
  const profile = str(values.profile);
  if (group !== undefined && profile !== undefined) {
    throw new UsageError("give either --group or --profile, not both");
  }
  return {
    ...(group !== undefined ? { group } : {}),
    ...(profile !== undefined ? { profile } : {}),
  };
}

function formatOrigin(s: SecretSummary): string {
  const base = s.scope === "global" ? "global" : `${s.scope} ${s.scopeName ?? ""}`.trim();
  return s.inherited ? `${base} (inherited)` : base;
}

export const secretCommands: Command[] = [
  {
    name: ["secret", "set"],
    usage: "<name> [--group <group> | --profile <profile>] [--site <origin>]... [--stdin | --sites-only]",
    summary:
      "Store or update an encrypted secret (prompts without echo, or reads from --stdin; --sites-only without --site removes all sites)",
    args: ["name"],
    options: {
      group: { type: "string" },
      profile: { type: "string" },
      site: { type: "string", multiple: true },
      stdin: { type: "boolean" },
      "sites-only": { type: "boolean" },
    },
    async run(ctx, [rawName], values) {
      const name = validated(SecretName, rawName ?? "", "secret name");
      const scope = scopeOf(values);
      const sites = strs(values.site);
      const fromStdin = flag(values.stdin);
      const sitesOnly = flag(values["sites-only"]);

      if (fromStdin && sitesOnly) {
        throw new UsageError("give either --stdin or --sites-only, not both");
      }

      let value: string | undefined;
      if (sitesOnly) {
        value = undefined;
      } else if (fromStdin) {
        if (!ctx.readStdin) throw new UsageError("--stdin is not available in this environment");
        const raw = (await ctx.readStdin()).replace(/\r?\n$/, "");
        if (raw.length === 0) throw new UsageError("secret value from stdin is empty");
        value = raw;
      } else {
        if (!ctx.interactive) {
          throw new UsageError("pass the value on stdin with --stdin, or use --sites-only (or run in a terminal to be prompted)");
        }
        const prompt =
          sites !== undefined ? `Value for secret "${name}" (leave empty to update sites only):` : `Value for secret "${name}":`;
        const entered = await ctx.prompter.askHidden(prompt);
        if (entered.length === 0) {
          if (sites === undefined) throw new UsageError("secret value cannot be empty");
          value = undefined;
        } else {
          value = entered;
        }
      }

      const result = await (await ctx.client()).call("secrets.set", {
        body: {
          name,
          ...scope,
          ...(value !== undefined ? { value } : {}),
          ...(sites !== undefined ? { sites } : sitesOnly ? { sites: [] } : {}),
        },
      });

      if (ctx.json) {
        ctx.io.out(JSON.stringify(result));
      } else {
        for (const w of result.warnings) ctx.io.err(`warning: ${w}`);
        const where = result.secret.scope === "global" ? "global" : `${result.secret.scope} ${result.secret.scopeName}`;
        ctx.io.out(`Saved secret ${result.secret.name} (${where}).`);
        if (result.secret.sites.length === 0) ctx.io.out("No sites: only scripts can use it.");
      }
      return 0;
    },
  },
  {
    name: ["secret", "list"],
    usage: "[--group <group> | --profile <profile>]",
    summary: "List secrets (own and inherited, without values)",
    options: {
      group: { type: "string" },
      profile: { type: "string" },
    },
    async run(ctx, _args, values) {
      const scope = scopeOf(values);
      const list = await (await ctx.client()).call("secrets.list", { query: scope });
      if (ctx.json) {
        ctx.io.out(JSON.stringify(list));
      } else {
        printTable(
          ctx.io,
          ["name", "from", "sites", "last used"],
          list.map((s) => [s.name, formatOrigin(s), s.sites.length ? s.sites.join(", ") : "(none)", formatTime(s.lastUsedAt)]),
          "(no secrets)",
        );
      }
      return 0;
    },
  },
  {
    name: ["secret", "delete"],
    usage: "<name> [--group <group> | --profile <profile>]",
    summary: "Delete a secret from a scope",
    args: ["name"],
    options: {
      group: { type: "string" },
      profile: { type: "string" },
    },
    async run(ctx, [rawName], values) {
      const name = validated(SecretName, rawName ?? "", "secret name");
      const scope = scopeOf(values);
      await (await ctx.client()).call("secrets.delete", { params: { name }, query: scope });
      ctx.io.out(ctx.json ? JSON.stringify({ ok: true }) : `Deleted secret ${name}.`);
      return 0;
    },
  },
];
