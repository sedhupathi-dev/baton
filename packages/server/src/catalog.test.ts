import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuditLog } from "./audit/log.ts";
import { catalogService } from "./catalog.ts";
import { homePaths } from "./config/home.ts";
import { eventBus } from "./events/bus.ts";
import { openStore } from "./store/db.ts";
import { createRepos } from "./store/repos/index.ts";
import { testAudit } from "./testing/audit.ts";

let dir: string;
let store: Awaited<ReturnType<typeof openStore>>;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "baton-catalog-"));
  store = await openStore(":memory:");
});
afterEach(async () => {
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

/** The catalog with a group and a profile; `meanwhile` happens between a call and its transaction. */
async function setup(meanwhile: () => Promise<unknown> = async () => {}) {
  const repos = createRepos(store.db);
  const clock = { now: () => new Date("2026-11-22T10:00:00.000Z") };
  const log = testAudit(store.db, clock);
  let racing = false;
  const change: AuditLog["change"] = async (fn) => {
    if (racing) await meanwhile();
    return log.change(fn);
  };
  let ids = 0;
  const catalog = catalogService({
    repos,
    browsers: { list: async () => [], isOpen: async () => false },
    events: eventBus(repos, clock, () => {}),
    clock,
    paths: homePaths(dir),
    newId: () => `id-${++ids}`,
    secrets: { deleteForScope: async () => {}, forgetMaskers: () => {} },
    licence: { has: () => false },
    audit: { change },
  });
  await catalog.createGroup("team");
  await catalog.createGroup("other");
  await catalog.createProfile("acct-a", "team");
  racing = true;
  const entries = async (action: string) =>
    (await log.page({ action }, { limit: 100 })).reverse().map((e) => JSON.parse(e.data) as Record<string, unknown>);
  return { catalog, repos, entries };
}

describe("two changes at once", () => {
  it("keep both, in a group's settings and in a profile's", async () => {
    const { catalog, entries } = await setup();
    await Promise.all([
      catalog.patchGroup("team", { set: { idleCloseMin: 5 } }),
      catalog.patchGroup("team", { set: { defaultPriority: 1 } }),
    ]);
    await Promise.all([
      catalog.patchProfile("acct-a", { set: { idleCloseMin: 5 } }),
      catalog.patchProfile("acct-a", { set: { defaultPriority: 1 } }),
    ]);
    expect((await catalog.group("team")).settings).toEqual({ idleCloseMin: 5, defaultPriority: 1 });
    expect((await catalog.profile("acct-a")).settings).toEqual({ idleCloseMin: 5, defaultPriority: 1 });
    expect(await entries("group.change")).toHaveLength(2);
  });

  it("says in a move which group the profile was in by then", async () => {
    let groupId = "";
    const t = await setup(async () => {
      await t.repos.profiles.update("id-3", { groupId });
    });
    groupId = (await t.repos.groups.byName("other"))?.id ?? "";
    await t.catalog.patchProfile("acct-a", { group: "team" });
    expect(await t.entries("profile.change")).toMatchObject([{ group: ["other", "team"] }]);
  });

  it.each([
    ["group", "group.change"],
    ["profile", "profile.change"],
  ])("leaves no entry for a %s that is gone by then", async (kind, action) => {
    const t = await setup(async () => {
      await t.repos.profiles.delete("id-3");
      await t.repos.groups.delete("id-1");
    });
    const patch = { set: { idleCloseMin: 5 } };
    const change = kind === "group" ? t.catalog.patchGroup("team", patch) : t.catalog.patchProfile("acct-a", patch);
    await expect(change).rejects.toMatchObject({ code: "not_found" });
    expect(await t.entries(action)).toEqual([]);
  });
});
