import { type Group, Name, type Profile, ScopedOverrides } from "@baton/shared";
import { formatTime, printPairs, printTable, show } from "../output.ts";
import { parseAssignments, validated } from "../values.ts";
import { printProfile } from "./settings.ts";
import { type Command, str } from "./types.ts";

const printGroup = (ctx: Parameters<Command["run"]>[0], g: Group) => {
  if (ctx.json) return ctx.io.out(JSON.stringify(g));
  printPairs(ctx.io, [
    ["group", g.name],
    ["profiles", String(g.profiles)],
    ["created", formatTime(g.createdAt)],
    [
      "settings",
      Object.keys(g.settings).length
        ? Object.entries(g.settings)
            .map(([k, v]) => `${k}=${show(v)}`)
            .join(", ")
        : "(none; global values apply)",
    ],
  ]);
};

const profileRow = (p: Profile) => [
  p.name,
  p.group,
  p.browser ? `${p.browser.state}${p.browser.overLimit ? " (over limit)" : ""}` : "closed",
  formatTime(p.createdAt),
];

const name = (value: string | undefined, what: string) => validated(Name, value, what);

export const catalogCommands: Command[] = [
  {
    name: ["group", "list"],
    usage: "",
    summary: "All groups",
    async run(ctx) {
      const groups = await (await ctx.client()).call("groups.list");
      if (ctx.json) ctx.io.out(JSON.stringify(groups));
      else
        printTable(
          ctx.io,
          ["group", "profiles", "settings"],
          groups.map((g) => [g.name, String(g.profiles), Object.keys(g.settings).join(", ")]),
        );
      return 0;
    },
  },
  {
    name: ["group", "create"],
    usage: "<name> [key=value...]",
    summary: "Create a group, optionally with settings",
    args: ["name"],
    rest: true,
    async run(ctx, [groupName, ...assignments]) {
      const settings = validated(ScopedOverrides, parseAssignments(assignments), "group settings");
      printGroup(ctx, await (await ctx.client()).call("groups.create", { body: { name: name(groupName, "group name"), settings } }));
      return 0;
    },
  },
  {
    name: ["group", "show"],
    usage: "<name>",
    summary: "One group and its settings",
    args: ["name"],
    async run(ctx, [groupName]) {
      printGroup(ctx, await (await ctx.client()).call("groups.get", { params: { name: name(groupName, "group name") } }));
      return 0;
    },
  },
  {
    name: ["group", "set"],
    usage: "<name> <key=value>...",
    summary: "Change a group's settings",
    args: ["name"],
    rest: true,
    minRest: 1,
    async run(ctx, [groupName, ...assignments]) {
      const set = validated(ScopedOverrides, parseAssignments(assignments), "group settings");
      printGroup(ctx, await (await ctx.client()).call("groups.patch", { params: { name: name(groupName, "group name") }, body: { set } }));
      return 0;
    },
  },
  {
    name: ["group", "unset"],
    usage: "<name> <key>...",
    summary: "Remove group settings so the global value applies",
    args: ["name"],
    rest: true,
    minRest: 1,
    async run(ctx, [groupName, ...keys]) {
      printGroup(
        ctx,
        await (await ctx.client()).call("groups.patch", { params: { name: name(groupName, "group name") }, body: { unset: keys } }),
      );
      return 0;
    },
  },
  {
    name: ["group", "delete"],
    usage: "<name>",
    summary: "Delete an empty group",
    args: ["name"],
    async run(ctx, [groupName]) {
      await (await ctx.client()).call("groups.delete", { params: { name: name(groupName, "group name") } });
      ctx.io.out(ctx.json ? JSON.stringify({ ok: true }) : `Deleted group ${groupName}.`);
      return 0;
    },
  },

  {
    name: ["profile", "list"],
    usage: "[--group <name>]",
    summary: "All profiles (or one group's)",
    options: { group: { type: "string" } },
    async run(ctx, _p, values) {
      const group = str(values.group);
      const profiles = await (await ctx.client()).call("profiles.list", { query: group ? { group: name(group, "group name") } : {} });
      if (ctx.json) ctx.io.out(JSON.stringify(profiles));
      else printTable(ctx.io, ["profile", "group", "browser", "created"], profiles.map(profileRow));
      return 0;
    },
  },
  {
    name: ["profile", "create"],
    usage: "<name> --group <group> [key=value...]",
    summary: "Create a profile in a group",
    options: { group: { type: "string" } },
    args: ["name"],
    rest: true,
    async run(ctx, [profileName, ...assignments], values) {
      const group = name(str(values.group), "--group");
      const settings = validated(ScopedOverrides, parseAssignments(assignments), "profile settings");
      printProfile(
        ctx,
        await (await ctx.client()).call("profiles.create", { body: { name: name(profileName, "profile name"), group, settings } }),
      );
      return 0;
    },
  },
  {
    name: ["profile", "show"],
    usage: "<name>",
    summary: "One profile, its browser, and where each setting comes from",
    args: ["name"],
    async run(ctx, [profileName]) {
      printProfile(ctx, await (await ctx.client()).call("profiles.get", { params: { name: name(profileName, "profile name") } }));
      return 0;
    },
  },
  {
    name: ["profile", "set"],
    usage: "<name> <key=value>...",
    summary: "Change a profile's own settings",
    args: ["name"],
    rest: true,
    minRest: 1,
    async run(ctx, [profileName, ...assignments]) {
      const set = validated(ScopedOverrides, parseAssignments(assignments), "profile settings");
      printProfile(
        ctx,
        await (await ctx.client()).call("profiles.patch", { params: { name: name(profileName, "profile name") }, body: { set } }),
      );
      return 0;
    },
  },
  {
    name: ["profile", "unset"],
    usage: "<name> <key>...",
    summary: "Remove profile settings so the group's value applies",
    args: ["name"],
    rest: true,
    minRest: 1,
    async run(ctx, [profileName, ...keys]) {
      printProfile(
        ctx,
        await (await ctx.client()).call("profiles.patch", { params: { name: name(profileName, "profile name") }, body: { unset: keys } }),
      );
      return 0;
    },
  },
  {
    name: ["profile", "move"],
    usage: "<name> <group>",
    summary: "Move a profile to another group",
    args: ["name", "group"],
    async run(ctx, [profileName, group]) {
      printProfile(
        ctx,
        await (await ctx.client()).call("profiles.patch", {
          params: { name: name(profileName, "profile name") },
          body: { group: name(group, "group name") },
        }),
      );
      return 0;
    },
  },
  {
    name: ["profile", "delete"],
    usage: "<name>",
    summary: "Move a profile (and its logins) to the trash",
    args: ["name"],
    async run(ctx, [profileName]) {
      const item = await (await ctx.client()).call("profiles.delete", { params: { name: name(profileName, "profile name") } });
      ctx.io.out(
        ctx.json
          ? JSON.stringify(item)
          : `Moved ${item.profile} to the trash (id ${item.id}); purged after ${formatTime(item.purgeAfter)}. Undo: baton trash restore ${item.id}`,
      );
      return 0;
    },
  },

  {
    name: ["trash", "list"],
    usage: "",
    summary: "Deleted profiles waiting to be purged",
    async run(ctx) {
      const items = await (await ctx.client()).call("trash.list");
      if (ctx.json) ctx.io.out(JSON.stringify(items));
      else
        printTable(
          ctx.io,
          ["id", "profile", "group", "deleted", "purged after"],
          items.map((t) => [t.id, t.profile, t.group, formatTime(t.deletedAt), formatTime(t.purgeAfter)]),
          "(trash is empty)",
        );
      return 0;
    },
  },
  {
    name: ["trash", "restore"],
    usage: "<id>",
    summary: "Bring a deleted profile back",
    args: ["id"],
    async run(ctx, [id = ""]) {
      printProfile(ctx, await (await ctx.client()).call("trash.restore", { params: { id } }));
      return 0;
    },
  },
  {
    name: ["trash", "delete"],
    usage: "<id>",
    summary: "Purge one deleted profile now",
    args: ["id"],
    async run(ctx, [id = ""]) {
      await (await ctx.client()).call("trash.delete", { params: { id } });
      ctx.io.out(ctx.json ? JSON.stringify({ ok: true }) : "Purged.");
      return 0;
    },
  },
  {
    name: ["trash", "empty"],
    usage: "",
    summary: "Purge every deleted profile now",
    async run(ctx) {
      const { removed } = await (await ctx.client()).call("trash.empty");
      ctx.io.out(ctx.json ? JSON.stringify({ removed }) : `Purged ${removed} profile(s).`);
      return 0;
    },
  },
];
