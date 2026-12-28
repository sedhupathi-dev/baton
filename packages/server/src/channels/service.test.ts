import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { catalogService } from "../catalog.ts";
import { homePaths } from "../config/home.ts";
import { eventBus } from "../events/bus.ts";
import { keyedLock } from "../lock.ts";
import { createKeyManager } from "../secrets/key.ts";
import { secretsService } from "../secrets/service.ts";
import { openStore, type Store } from "../store/db.ts";
import { createRepos, type Repos } from "../store/repos/index.ts";
import { testAudit } from "../testing/audit.ts";
import { follows } from "./rules.ts";
import type { Destination } from "./send.ts";
import { SendError } from "./send-error.ts";
import { channelsService } from "./service.ts";

const SLACK = "https://hooks.slack.com/services/T000/B000/abcdefghijklmnopqrstuvwx";
const EMAIL = {
  host: "mail.example.com",
  security: "starttls" as const,
  user: "baton",
  password: "mail-password-1",
  from: "baton@example.com",
  to: ["team@example.com"],
};

let dir: string;
let store: Store;
let repos: Repos;
let licensed: boolean;
let sent: Destination[];
let fail: string | null;

function setup() {
  const clock = { now: () => new Date("2026-12-28T10:00:00.000Z") };
  const events = eventBus(repos, clock);
  let n = 0;
  const newId = () => `id${++n}`;
  const paths = homePaths(dir);
  const audit = testAudit(store.db, clock);
  const keyManager = createKeyManager({ keyFile: paths.secretKey, envKey: undefined });
  const secrets = secretsService({ repos, keyManager, events, clock, newId, audit });
  const browsers = { list: async () => [], isOpen: async () => false };
  const catalog = catalogService({ repos, browsers, events, clock, paths, newId, secrets, audit, licence: { has: () => false } });
  const channels = channelsService({
    turn: keyedLock(),
    repos,
    secrets,
    licence: { has: () => licensed },
    audit,
    clock,
    newId,
    send: async (to) => {
      sent.push(to);
      if (fail !== null) throw new SendError(fail);
    },
  });
  return { secrets, catalog, channels };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "baton-channels-"));
  store = await openStore(":memory:");
  repos = createRepos(store.db);
  licensed = true;
  sent = [];
  fail = null;
});
afterEach(async () => {
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

/** Everything the database holds, the vault's ciphertexts included. */
async function dump(): Promise<string> {
  const tables = ["channels", "messages", "secrets", "audit", "events"] as const;
  return JSON.stringify(await Promise.all(tables.map((t) => store.db.selectFrom(t).selectAll().execute())));
}

describe("channels", () => {
  it("keeps the address and the password in the vault, and gives neither back", async () => {
    const { channels } = setup();
    const slack = await channels.add({ name: "alerts", kind: "slack", webhook: SLACK });
    const email = await channels.add({ name: "mail", kind: "email", email: EMAIL });
    expect(slack).toMatchObject({ webhookHost: "hooks.slack.com", events: ["needs_takeover", "failed", "parked"], takeoverLink: false });
    expect(email.email).toMatchObject({ port: 587, hasPassword: true });
    for (const text of [JSON.stringify(await channels.list()), await dump()]) {
      expect(text).not.toContain("abcdefghijklmnopqrstuvwx");
      expect(text).not.toContain("mail-password-1");
      expect(text).not.toContain("T000");
    }
    expect((await repos.audit.page({}, { limit: 10 })).map((e) => e.action)).toEqual(["channel.add", "channel.add"]);
    await channels.test("alerts");
    await channels.test("mail");
    expect(sent).toMatchObject([{ webhook: SLACK }, { password: "mail-password-1", port: 587 }]);
  });

  it("can't be reached by a name, a script or a listing, and is masked everywhere", async () => {
    const { channels, secrets, catalog } = setup();
    await catalog.createGroup("team");
    await catalog.createProfile("acct-a", "team");
    await channels.add({ name: "alerts", kind: "slack", webhook: SLACK });
    await channels.add({ name: "mail", kind: "email", email: EMAIL });
    expect(await secrets.list()).toEqual([]);
    expect(await secrets.list({ profile: "acct-a" })).toEqual([]);
    for (const name of ["channel:webhook", "channel:password"]) {
      expect(await secrets.resolve(name, "acct-a")).toBeNull();
      expect(await secrets.identify(name, "acct-a")).toBeNull();
      await expect(secrets.delete(name)).rejects.toThrow("no secret");
    }
    expect(await secrets.fillableForProfile("acct-a")).toEqual([]);
    expect(await secrets.hasForProfile("acct-a")).toBe(false);
    const text = `${SLACK} then abcdefghijklmnopqrstuvwx and mail-password-1`;
    for (const mask of [await secrets.maskerForProfile("acct-a"), await secrets.maskerForAll(), (await secrets.maskerForAudit())()]) {
      expect(mask(text)).toBe("[secret] then [secret] and [secret]");
    }
  });

  it("masks a new value at once, and stops when the channel is removed", async () => {
    const { channels, secrets } = setup();
    expect((await secrets.maskerForAll())(SLACK)).toBe(SLACK);
    await channels.add({ name: "alerts", kind: "slack", webhook: SLACK });
    expect((await secrets.maskerForAll())(SLACK)).toBe("[secret]");
    await channels.remove("alerts");
    expect((await secrets.maskerForAll())(SLACK)).toBe(SLACK);
    expect(await repos.secrets.listSystem()).toEqual([]);
  });

  it("needs a team licence to set up, change and test; pausing and removing always work", async () => {
    const { channels } = setup();
    await channels.add({ name: "alerts", kind: "slack", webhook: SLACK });
    licensed = false;
    await expect(channels.add({ name: "other", kind: "slack", webhook: SLACK })).rejects.toThrow("team licence");
    await expect(channels.change("alerts", { events: ["done"] })).rejects.toThrow("team licence");
    await expect(channels.change("alerts", { paused: false })).rejects.toThrow("team licence");
    await expect(channels.change("alerts", { paused: true, events: ["done"] })).rejects.toThrow("team licence");
    await expect(channels.test("alerts")).rejects.toThrow("team licence");
    expect(sent).toEqual([]);
    expect((await channels.change("alerts", { paused: true })).paused?.why).toBe("user");
    await channels.remove("alerts");
    expect(await channels.list()).toEqual([]);
  });

  it("stays limited, hearing of nothing, when what it was limited to is deleted", async () => {
    const { channels, catalog } = setup();
    await catalog.createGroup("team");
    await channels.add({ name: "some", kind: "slack", webhook: SLACK, groups: ["team"] });
    await catalog.deleteGroup("team");
    await catalog.createGroup("team");
    expect((await channels.list())[0]).toMatchObject({ groups: [], limited: true });
    await channels.change("some", { events: ["done"] });
    const record = (await repos.channels.byName("some")) as NonNullable<Awaited<ReturnType<typeof repos.channels.byName>>>;
    expect(follows(record, "done", { id: "p1", groupId: "g-new" })).toBe(false);
  });

  it("doesn't pair a stored password with settings that changed while it was being judged", async () => {
    const { channels } = setup();
    await channels.add({ name: "mail", kind: "email", email: EMAIL });
    const { password: _, ...without } = EMAIL;
    const results = await Promise.allSettled([
      channels.change("mail", { email: { ...EMAIL, host: "other.example.com", password: "another-password" } }),
      channels.change("mail", { email: { ...without, to: ["b@example.com"] } }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    await channels.test("mail");
    const to = sent.at(-1) as { host: string; password: string };
    expect([to.host, to.password]).toEqual(
      to.host === "other.example.com" ? ["other.example.com", "another-password"] : ["mail.example.com", "mail-password-1"],
    );
  });

  it("sends a stored password only where it was given for", async () => {
    const { channels } = setup();
    await channels.add({ name: "mail", kind: "email", email: EMAIL });
    const { password: _, ...without } = EMAIL;
    await channels.change("mail", { email: { ...without, to: ["other@example.com"] } });
    await channels.test("mail");
    expect(sent.at(-1)).toMatchObject({ password: "mail-password-1", to: ["other@example.com"] });
    for (const changed of [{ host: "mail.evil.example" }, { port: 2525 }, { security: "tls" as const }, { user: "someone" }]) {
      await expect(channels.change("mail", { email: { ...without, ...changed } })).rejects.toThrow("give the mail password");
    }
    const { user: __, ...anonymous } = without;
    expect((await channels.change("mail", { email: anonymous })).email).toMatchObject({ user: null, hasPassword: false });
    expect(await repos.secrets.listSystem()).toEqual([]);
  });

  it("refuses what doesn't fit the kind, names that don't exist and a name twice, leaving nothing behind", async () => {
    const { channels } = setup();
    await expect(channels.add({ name: "a", kind: "slack" })).rejects.toThrow("webhook address");
    await expect(channels.add({ name: "a", kind: "slack", webhook: SLACK, email: EMAIL })).rejects.toThrow("webhook address");
    await expect(channels.add({ name: "a", kind: "email", webhook: SLACK })).rejects.toThrow("mail settings");
    await expect(channels.add({ name: "a", kind: "slack", webhook: SLACK, groups: ["nope"] })).rejects.toThrow("no group");
    await channels.add({ name: "a", kind: "slack", webhook: SLACK });
    await expect(channels.add({ name: "a", kind: "email", email: EMAIL })).rejects.toThrow("already a channel");
    expect(await repos.secrets.listSystem()).toHaveLength(1);
  });

  it("says when a test doesn't arrive", async () => {
    const { channels } = setup();
    await channels.add({ name: "alerts", kind: "slack", webhook: SLACK });
    expect(await channels.test("alerts")).toEqual({ ok: true, error: null });
    fail = "Slack answered 404";
    expect(await channels.test("alerts")).toEqual({ ok: false, error: "Slack answered 404" });
  });

  it("follows its events, and only its groups and profiles", async () => {
    const { channels, catalog } = setup();
    await catalog.createGroup("team");
    await catalog.createGroup("other");
    await catalog.createProfile("acct-a", "team");
    await catalog.createProfile("acct-b", "other");
    await catalog.createProfile("acct-c", "other");
    await channels.add({ name: "all", kind: "slack", webhook: SLACK });
    await channels.add({ name: "some", kind: "slack", webhook: SLACK, events: ["done"], groups: ["team"], profiles: ["acct-b"] });
    const of = async (name: string) => (await repos.profiles.byName(name)) as { id: string; groupId: string };
    const all = (await repos.channels.byName("all")) as NonNullable<Awaited<ReturnType<typeof repos.channels.byName>>>;
    const some = (await repos.channels.byName("some")) as typeof all;
    expect(follows(all, "failed", await of("acct-c"))).toBe(true);
    expect(follows(all, "done", await of("acct-c"))).toBe(false);
    expect(follows(all, "failed", null)).toBe(true);
    expect(follows(some, "done", await of("acct-a"))).toBe(true);
    expect(follows(some, "done", await of("acct-b"))).toBe(true);
    expect(follows(some, "done", await of("acct-c"))).toBe(false);
    expect(follows(some, "failed", await of("acct-a"))).toBe(false);
    expect(follows(some, "done", null)).toBe(false);
  });
});
