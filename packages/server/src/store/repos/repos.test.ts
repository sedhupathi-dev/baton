import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openStore, type Store } from "../db.ts";
import { type BrowserRecord, createRepos, type Repos, type RunRecord } from "./index.ts";

let store: Store;
let repos: Repos;
const at = "2026-11-22T10:00:00.000Z";

beforeEach(async () => {
  store = await openStore(":memory:");
  repos = createRepos(store.db);
});
afterEach(() => store.close());

async function seed() {
  await repos.groups.create({ id: "g1", name: "team", createdAt: at, settings: { idleCloseMin: 5 } });
  await repos.profiles.create({ id: "p1", name: "acct-a", groupId: "g1", createdAt: at, settings: {} });
}

describe("settings", () => {
  it("is empty until set, then round-trips", async () => {
    expect(await repos.settings.getGlobal()).toEqual({});
    await repos.settings.setGlobal({ maxBrowsers: 3, takeoverTimeoutMin: null });
    expect(await repos.settings.getGlobal()).toEqual({ maxBrowsers: 3, takeoverTimeoutMin: null });
  });
  it("refuses invalid settings", async () => {
    await expect(repos.settings.setGlobal({ maxBrowsers: 0 })).rejects.toThrow();
  });
});

describe("groups and profiles", () => {
  it("counts profiles per group and joins the group name", async () => {
    await seed();
    expect(await repos.groups.byName("team")).toMatchObject({ id: "g1", profiles: 1, settings: { idleCloseMin: 5 } });
    expect(await repos.profiles.byName("acct-a")).toMatchObject({ groupName: "team" });
  });
  it("keeps names unique", async () => {
    await seed();
    await expect(repos.groups.create({ id: "g2", name: "team", createdAt: at, settings: {} })).rejects.toThrow(/UNIQUE/);
  });
  it("won't create a profile in a missing group", async () => {
    await expect(repos.profiles.create({ id: "p", name: "x", groupId: "nope", createdAt: at, settings: {} })).rejects.toThrow(
      /FOREIGN KEY/,
    );
  });
});

describe("browsers", () => {
  const record = (over: Partial<BrowserRecord> = {}): BrowserRecord => ({
    profileId: "p1",
    state: "open",
    pid: 42,
    port: 9333,
    display: 99,
    openedAt: at,
    overLimit: true,
    holders: [{ id: "h1", kind: "manual", since: at, lastActiveAt: at }],
    idleSince: null,
    leaseUntil: "2026-11-22T10:10:00.000Z",
    missedPings: 0,
    ...over,
  });

  it("round-trips a record, booleans and holders included", async () => {
    await seed();
    await repos.browsers.put(record());
    expect(await repos.browsers.get("p1")).toEqual(record());
    await repos.browsers.put(record({ state: "closing", holders: [] }));
    expect((await repos.browsers.get("p1"))?.state).toBe("closing");
  });
  it("finds expired leases and renews them", async () => {
    await seed();
    await repos.browsers.put(record());
    expect(await repos.browsers.expired("2026-11-22T10:20:00.000Z")).toHaveLength(1);
    await repos.browsers.renewLeases("2026-11-22T10:30:00.000Z");
    expect(await repos.browsers.expired("2026-11-22T10:20:00.000Z")).toHaveLength(0);
  });
});

describe("events, tokens, trash", () => {
  it("lists events after an id", async () => {
    const a = await repos.events.add({ at, type: "browser.opened", subject: "acct-a", data: { overLimit: false } });
    await repos.events.add({ at, type: "browser.closed", subject: "acct-a", data: {} });
    const after = await repos.events.list({ after: a.id });
    expect(after.map((e) => e.type)).toEqual(["browser.closed"]);
  });
  it("finds tokens by hash and deletes them", async () => {
    await repos.tokens.create({ id: "t1", name: "cli", hash: "abc", createdAt: at, scope: "full", userId: null, kind: "api" });
    expect(await repos.tokens.byHash("abc")).toMatchObject({ id: "t1", lastUsedAt: null });
    expect(await repos.tokens.delete("t1")).toBe(true);
    expect(await repos.tokens.delete("t1")).toBe(false);
  });
  it("lists trash due for purging", async () => {
    await repos.trash.add({
      id: "x",
      profileId: "p1",
      profileName: "acct-a",
      groupName: "team",
      settings: {},
      path: "/t/x",
      deletedAt: at,
      purgeAfter: "2026-12-01T00:00:00.000Z",
    });
    expect(await repos.trash.due("2026-11-30T00:00:00.000Z")).toHaveLength(0);
    expect(await repos.trash.due("2026-12-02T00:00:00.000Z")).toHaveLength(1);
  });
});

describe("automations saved by an older baton", () => {
  it("read as not loaded, asking for a reload, instead of failing", async () => {
    const { openStore } = await import("../db.ts");
    const { createRepos } = await import("./index.ts");
    const store = await openStore(":memory:");
    const repos = createRepos(store.db);
    await store.db
      .insertInto("automations")
      .values({
        name: "old",
        path: "/x/old.ts",
        added_at: "x",
        loaded_at: "x",
        info: JSON.stringify({ name: "old", site: "app.example.com" }),
        error: null,
      })
      .execute();
    expect(await repos.automations.get("old")).toMatchObject({
      info: null,
      error: expect.stringMatching(/older version of baton: reload it/),
    });
    await store.close();
  });
});

describe("runs list", () => {
  const run = (id: string, createdAt: string, status: RunRecord["status"]): RunRecord => ({
    id,
    automation: "upload-listing",
    automationPath: "/automations/upload-listing.ts",
    profileId: "p1",
    profile: "acct-a",
    status,
    input: null,
    state: null,
    position: null,
    currentStep: null,
    itemIndex: null,
    itemsTotal: null,
    reason: null,
    error: null,
    result: null,
    targetId: null,
    createdAt,
    startedAt: null,
    endedAt: null,
    controller: null,
    waitingSince: null,
    controlRequest: null,
    hooks: null,
    priority: 0,
    notBefore: null,
    sites: [],
    pace: "normal",
    handoverAtEnd: false,
    atEnd: false,
    requestKey: null,
  });
  const ids = (runs: RunRecord[]) => runs.map((r) => r.id);

  beforeEach(async () => {
    await seed();
    await repos.runs.put(run("r1", "2026-11-20T10:00:00.000Z", "done"));
    await repos.runs.put(run("r2", "2026-11-22T09:00:00.000Z", "failed"));
    await repos.runs.put(run("r3", "2026-11-22T09:00:00.000Z", "stopped"));
    await repos.runs.put(run("r4", "2026-11-22T09:30:00.000Z", "running"));
    await repos.runs.put(run("r5", "2026-11-22T09:45:00.000Z", "needs_takeover"));
  });

  it("splits runs under way from the rest", async () => {
    expect(ids(await repos.runs.list({ active: true }))).toEqual(["r5", "r4"]);
    expect(ids(await repos.runs.list({ active: false }))).toEqual(["r3", "r2", "r1"]);
  });
  it("keeps runs queued since a time", async () => {
    expect(ids(await repos.runs.list({ active: false, since: "2026-11-21T10:00:00.000Z" }))).toEqual(["r3", "r2"]);
  });
  it("pages by the last run shown, runs queued at the same moment included", async () => {
    const first = await repos.runs.list({ limit: 3 });
    expect(ids(first)).toEqual(["r5", "r4", "r3"]);
    const last = first.at(-1) as RunRecord;
    expect(ids(await repos.runs.list({ limit: 3, before: { createdAt: last.createdAt, id: last.id } }))).toEqual(["r2", "r1"]);
  });
});
