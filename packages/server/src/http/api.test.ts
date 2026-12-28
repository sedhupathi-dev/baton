import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Client } from "@baton/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ApiHarness, apiHarness } from "../testing/api-harness.ts";

let h: ApiHarness;
let anon: Client;
let client: Client;
let dir: string;

beforeEach(async () => {
  h = await apiHarness();
  ({ anon, client, dir } = h);
});
afterEach(() => h.cleanup());

describe("auth", () => {
  it("answers health without a token; over the network everything else needs a sign-in", async () => {
    expect(await h.remoteAnon.call("health")).toMatchObject({ ok: true });
    await expect(h.remoteAnon.call("groups.list")).rejects.toMatchObject({ code: "unauthorized", status: 401 });
    expect(await anon.call("groups.list")).toEqual([]); // the local socket needs none
  });
  it("refuses a wrong password", async () => {
    await expect(h.remoteAnon.call("session.create", { body: { password: "nope nope" } })).rejects.toMatchObject({
      code: "unauthorized",
    });
  });
  it("lets a signed-in caller make more tokens without the password, and revoke them", async () => {
    const extra = await client.call("tokens.create", { body: { name: "agent" } });
    expect((await client.call("tokens.list")).map((t) => t.name)).toEqual(["test", "agent"]);
    await client.call("tokens.revoke", { params: { id: extra.id } });
    expect((await client.call("tokens.list")).map((t) => t.name)).toEqual(["test"]);
  });
});

describe("disk", () => {
  it("says what BATON_HOME takes, to a signed-in caller", async () => {
    await mkdir(h.paths.uploads);
    await writeFile(join(h.paths.uploads, "photo.png"), Buffer.alloc(10_000, 1));
    const disk = await client.call("disk");
    expect(disk.parts.uploads).toBeGreaterThanOrEqual(10_000);
    expect(disk.total).toBeGreaterThanOrEqual(disk.parts.uploads);
    expect(disk.free).toBeGreaterThan(0);
    await expect(h.remoteAnon.call("disk")).rejects.toMatchObject({ code: "unauthorized" });
  });
});

describe("settings", () => {
  it("shows stored and effective settings, sets and unsets", async () => {
    expect((await client.call("settings.get")).effective.maxBrowsers).toBe(2);
    const set = await client.call("settings.patch", { body: { set: { maxBrowsers: 3, takeoverTimeoutMin: null } } });
    expect(set.stored).toEqual({ maxBrowsers: 3, takeoverTimeoutMin: null });
    const unset = await client.call("settings.patch", { body: { unset: ["maxBrowsers"] } });
    expect(unset.stored).toEqual({ takeoverTimeoutMin: null });
    expect(unset.effective.maxBrowsers).toBe(2);
  });
  it("rejects bad values with a readable message", async () => {
    await expect(client.call("settings.patch", { body: { set: { maxBrowsers: 0 } } })).rejects.toMatchObject({ code: "invalid" });
  });
});

describe("groups and profiles", () => {
  it("creates, shows where each setting comes from, moves and deletes to the trash", async () => {
    await client.call("groups.create", { body: { name: "team", settings: { idleCloseMin: 20 } } });
    await client.call("groups.create", { body: { name: "studio" } });
    const created = await client.call("profiles.create", {
      body: { name: "acct-a", group: "team", settings: { windowSize: "1366,768" } },
    });
    expect(created.effective.idleCloseMin).toEqual({ value: 20, source: "group" });
    expect(created.effective.windowSize).toEqual({ value: "1366,768", source: "profile" });
    expect((await stat(join(dir, "profiles", "id3"))).isDirectory()).toBe(true);

    const moved = await client.call("profiles.patch", { params: { name: "acct-a" }, body: { group: "studio", unset: ["windowSize"] } });
    expect(moved).toMatchObject({ group: "studio", settings: {} });
    await expect(client.call("groups.delete", { params: { name: "studio" } })).rejects.toMatchObject({ code: "conflict" });

    const trashed = await client.call("profiles.delete", { params: { name: "acct-a" } });
    expect(trashed).toMatchObject({ profile: "acct-a", group: "studio", purgeAfter: "2026-12-06T10:00:00.000Z" });
    expect((await stat(join(dir, "trash", "id3"))).isDirectory()).toBe(true);
    await expect(client.call("profiles.get", { params: { name: "acct-a" } })).rejects.toMatchObject({ code: "not_found" });

    const restored = await client.call("trash.restore", { params: { id: trashed.id } });
    expect(restored.name).toBe("acct-a");
    expect(await client.call("trash.list")).toEqual([]);
  });
  it("rejects bad names and duplicates", async () => {
    await expect(client.call("groups.create", { body: { name: "Bad Name" } })).rejects.toMatchObject({ code: "invalid" });
    await client.call("groups.create", { body: { name: "team" } });
    await expect(client.call("groups.create", { body: { name: "team" } })).rejects.toMatchObject({ code: "conflict" });
  });
});

describe("browsers", () => {
  beforeEach(async () => {
    await client.call("groups.create", { body: { name: "team" } });
    for (const name of ["acct-a", "acct-b", "acct-c"]) await client.call("profiles.create", { body: { name, group: "team" } });
  });

  it("opens, lists, refuses over the limit with details, opens over it when asked, closes", async () => {
    await client.call("browser.open", { params: { name: "acct-a" }, body: {} });
    await client.call("browser.open", { params: { name: "acct-b" }, body: {} });
    const err = await client.call("browser.open", { params: { name: "acct-c" }, body: {} }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "over_limit", status: 409, details: { open: 2, max: 2, machine: { cpuPercent: 12 } } });
    await client.call("browser.open", { params: { name: "acct-c" }, body: { overLimit: true } });
    expect((await client.call("status")).browsers).toEqual({ open: 3, max: 2 });
    await expect(client.call("profiles.delete", { params: { name: "acct-a" } })).rejects.toMatchObject({ code: "conflict" });
    await client.call("browser.close", { params: { name: "acct-a" } });
    expect((await client.call("browsers.list")).map((b) => b.profile)).toEqual(["acct-b", "acct-c"]);
    const types = (await client.call("events.list")).map((e) => e.type);
    expect(types.filter((t) => t.startsWith("browser."))).toEqual(["browser.opened", "browser.opened", "browser.opened", "browser.closed"]);
  });
  it("keeps a hold alive with touch", async () => {
    const { holderId } = await client.call("browser.open", { params: { name: "acct-a" }, body: {} });
    const b = await client.call("browser.touch", { params: { name: "acct-a" }, body: { holderId } });
    expect(b.holders[0]?.id).toBe(holderId);
  });
  it("answers JSON for unknown routes", async () => {
    await expect(client.call("profiles.get", { params: { name: "nope" } })).rejects.toMatchObject({ code: "not_found" });
  });
});
