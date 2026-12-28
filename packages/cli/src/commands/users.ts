import { UserName, UserRole } from "@baton/shared";
import type { CliContext } from "../context.ts";
import { formatTime, printTable } from "../output.ts";
import { UsageError, validated } from "../values.ts";
import type { Command } from "./types.ts";

/**
 * Passwords are never arguments (those show in the shell's history and in `ps`): typed at the terminal without
 * echo, or read from standard input, one per line, in the order asked.
 */
async function askPasswords(ctx: CliContext, ...prompts: string[]): Promise<string[]> {
  if (ctx.interactive) {
    const answers: string[] = [];
    for (const prompt of prompts) answers.push(await ctx.prompter.askHidden(prompt));
    return answers;
  }
  const lines = (await ctx.readStdin?.())?.split(/\r?\n/) ?? [];
  if (prompts.some((_, i) => !lines[i]))
    throw new UsageError(prompts.length === 1 ? "give the password on standard input" : "give one password per line on standard input");
  return lines.slice(0, prompts.length);
}

/** A new password, typed twice at a terminal so a typing mistake doesn't lock anyone out. */
async function askNewPassword(ctx: CliContext, name: string): Promise<string> {
  const prompts = ctx.interactive ? [`New password for ${name}:`, "Again:"] : [`New password for ${name}:`];
  const [password = "", again] = await askPasswords(ctx, ...prompts);
  if (again !== undefined && again !== password) throw new UsageError("the two passwords differ");
  return password;
}

const nameOf = (value: string | undefined) => validated(UserName, value ?? "", "user name");
const roleOf = (value: string | undefined) => validated(UserRole, value ?? "", "role (admin, developer or operator)");

function setDisabled(command: "disable" | "enable", summary: string): Command {
  return {
    name: ["user", command],
    usage: "<name>",
    summary,
    args: ["name"],
    async run(ctx, [name]) {
      const user = await (await ctx.client()).call("users.update", {
        params: { name: nameOf(name) },
        body: { disabled: command === "disable" },
      });
      ctx.io.out(ctx.json ? JSON.stringify(user) : `${user.name} is ${user.disabled ? "disabled" : "enabled"}.`);
      return 0;
    },
  };
}

export const userCommands: Command[] = [
  {
    name: ["user", "list"],
    usage: "",
    summary: "Who can sign in, and with which role (admin only)",
    async run(ctx) {
      const users = await (await ctx.client()).call("users.list");
      if (ctx.json) ctx.io.out(JSON.stringify(users));
      else
        printTable(
          ctx.io,
          ["NAME", "ROLE", "STATE", "CREATED"],
          users.map((u) => [u.name, u.role, u.disabled ? "disabled" : "enabled", formatTime(u.createdAt)]),
        );
      return 0;
    },
  },
  {
    name: ["user", "add"],
    usage: "<name> <admin|developer|operator>",
    summary: "Add a user; asks for their password, or reads it from standard input (more than one user needs a team licence)",
    args: ["name", "role"],
    async run(ctx, [rawName, rawRole]) {
      const [name, role] = [nameOf(rawName), roleOf(rawRole)];
      const client = await ctx.client();
      const user = await client.call("users.create", { body: { name, role, password: await askNewPassword(ctx, name) } });
      ctx.io.out(ctx.json ? JSON.stringify(user) : `Added ${user.name} (${user.role}).`);
      return 0;
    },
  },
  {
    name: ["user", "role"],
    usage: "<name> <admin|developer|operator>",
    summary: "Change a user's role; signs their browsers out",
    args: ["name", "role"],
    async run(ctx, [name, role]) {
      const user = await (await ctx.client()).call("users.update", { params: { name: nameOf(name) }, body: { role: roleOf(role) } });
      ctx.io.out(ctx.json ? JSON.stringify(user) : `${user.name} is now ${user.role}.`);
      return 0;
    },
  },
  setDisabled("disable", "Stop a user signing in and stop their tokens, keeping the account"),
  setDisabled("enable", "Let a disabled user in again"),
  {
    name: ["user", "password"],
    usage: "<name>",
    summary: "Set a user's password (your own: asks for the current one first)",
    args: ["name"],
    async run(ctx, [rawName]) {
      const name = nameOf(rawName);
      const client = await ctx.client();
      const me = await client.call("me.get");
      if (me.name?.toLowerCase() === name.toLowerCase()) {
        const prompts = [`Current password for ${name}:`, `New password for ${name}:`, ...(ctx.interactive ? ["Again:"] : [])];
        const [old = "", password = "", again] = await askPasswords(ctx, ...prompts);
        if (again !== undefined && again !== password) throw new UsageError("the two passwords differ");
        await client.call("me.password", { body: { old, password } });
      } else {
        await client.call("users.update", { params: { name }, body: { password: await askNewPassword(ctx, name) } });
      }
      ctx.io.out(ctx.json ? JSON.stringify({ ok: true }) : `Changed the password of ${name}.`);
      return 0;
    },
  },
  {
    name: ["user", "delete"],
    usage: "<name>",
    summary: "Delete a user and their tokens; runs keep their name",
    args: ["name"],
    async run(ctx, [rawName]) {
      const name = nameOf(rawName);
      await (await ctx.client()).call("users.delete", { params: { name } });
      ctx.io.out(ctx.json ? JSON.stringify({ ok: true }) : `Deleted ${name}.`);
      return 0;
    },
  },
];
