import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { catalogService } from "../catalog.ts";
import { homePaths } from "../config/home.ts";
import { eventBus } from "../events/bus.ts";
import { appliedMigrations, backupDatabase } from "../store/backup.ts";
import { openStore, type Store } from "../store/db.ts";
import { createRepos, type Repos } from "../store/repos/index.ts";
import { testAudit } from "../testing/audit.ts";
import { KEY_BYTES } from "./crypto.ts";
import { createKeyManager } from "./key.ts";
import { secretsService } from "./service.ts";

let dir: string;
let store: Store;
let repos: Repos;
let now: Date;
let n = 0;

function makeFixture(opts?: { fileDb?: boolean; envKey?: string }) {
  const paths = homePaths(dir);
  const clock = { now: () => now };
  const events = eventBus(repos, clock);
  const newId = () => `id${++n}`;
  const keyManager = createKeyManager({ keyFile: paths.secretKey, envKey: opts?.envKey });
  const audit = testAudit(store.db, clock);
  const secrets = secretsService({ repos, keyManager, events, clock, newId, audit });
  const browsers = { list: async () => [], isOpen: async () => false };
  const catalog = catalogService({ repos, browsers, events, clock, paths, newId, secrets, audit, licence: { has: () => false } });
  return { paths, clock, events, keyManager, secrets, catalog, audit };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "baton-secrets-svc-"));
  now = new Date("2026-12-26T10:00:00.000Z");
  n = 0;
  store = await openStore(":memory:");
  repos = createRepos(store.db);
});

afterEach(async () => {
  await store.close();
  await rm(dir, { recursive: true, force: true });
});

describe("secrets service", () => {
  it("has the masker of a value being set built before the transaction", async () => {
    const { secrets, audit } = makeFixture();
    const change = vi.spyOn(audit, "change");
    await secrets.set({ name: "a", value: "first-value-1" });
    expect(change.mock.calls[0]?.[1]).toMatchObject([{ action: "secret.set", extra: ["first-value-1"] }]);
  });

  it("caches maskers, and set, delete and moving a profile change the result at once", async () => {
    const { catalog, secrets } = makeFixture();
    await catalog.createGroup("team");
    await catalog.createGroup("other");
    await catalog.createProfile("acct-a", "team");
    const text = "first-value-1 group-value-2 other-value-3 extra-value-4";
    const masked = async () => (await secrets.maskerForProfile("acct-a"))(text);

    expect(await masked()).toBe(text);
    await secrets.set({ name: "a", profile: "acct-a", value: "first-value-1" });
    await secrets.set({ name: "b", group: "team", value: "group-value-2" });
    await secrets.set({ name: "c", group: "other", value: "other-value-3" });
    expect(await masked()).toBe("[secret] [secret] other-value-3 extra-value-4");
    expect(await secrets.maskerForProfile("acct-a")).toBe(await secrets.maskerForProfile("acct-a"));
    expect((await secrets.maskerForAll())(text)).toBe("[secret] [secret] [secret] extra-value-4");
    expect((await secrets.maskerForProfile("acct-a", ["extra-value-4"]))(text)).toBe("[secret] [secret] other-value-3 [secret]");

    await catalog.patchProfile("acct-a", { group: "other" });
    expect(await masked()).toBe("[secret] group-value-2 [secret] extra-value-4");

    await secrets.delete("a", { profile: "acct-a" });
    expect(await masked()).toBe("first-value-1 group-value-2 [secret] extra-value-4");
    expect((await secrets.maskerForAll())(text)).toBe("first-value-1 [secret] [secret] extra-value-4");
  });

  it("sets, lists (own + inherited), updates sites only, resolves with precedence, and deletes", async () => {
    const { catalog, secrets } = makeFixture();
    await catalog.createGroup("team");
    await catalog.createProfile("acct-a", "team");

    const gSet = await secrets.set({ name: "shared", value: "global-val", sites: ["https://app.example.com"] });
    expect(gSet.warnings).toEqual([]);
    expect(gSet.secret).toMatchObject({
      name: "shared",
      scope: "global",
      scopeName: null,
      inherited: false,
      sites: ["https://app.example.com"],
      lastUsedAt: null,
    });
    expect(JSON.stringify(gSet)).not.toContain("global-val");

    const httpSet = await secrets.set({ name: "local-dev", value: "dev-val", sites: ["http://127.0.0.1:8080"] });
    expect(httpSet.warnings).toHaveLength(1);
    expect(httpSet.warnings[0]).toContain("http://127.0.0.1:8080");

    // Empty sites list is allowed (for ctx.secret only).
    const emptySites = await secrets.set({ name: "script-only", value: "script-val", sites: [] });
    expect(emptySites.secret.sites).toEqual([]);

    // Group overrides global `shared`, adds `team-key`.
    await secrets.set({ name: "shared", group: "team", value: "group-val", sites: ["https://*.example.com"] });
    await secrets.set({ name: "team-key", group: "team", value: "team-val" });

    // Profile overrides `shared` again.
    await secrets.set({ name: "shared", profile: "acct-a", value: "profile-val", sites: ["https://acct.example.com"] });

    // List global: only global secrets.
    expect((await secrets.list()).map((s) => [s.name, s.scope, s.inherited])).toEqual([
      ["local-dev", "global", false],
      ["script-only", "global", false],
      ["shared", "global", false],
    ]);

    // List group: own + inherited from global.
    expect((await secrets.list({ group: "team" })).map((s) => [s.name, s.scope, s.scopeName, s.inherited])).toEqual([
      ["local-dev", "global", null, true],
      ["script-only", "global", null, true],
      ["shared", "group", "team", false],
      ["team-key", "group", "team", false],
    ]);

    // List profile: profile > group > global.
    expect((await secrets.list({ profile: "acct-a" })).map((s) => [s.name, s.scope, s.scopeName, s.inherited])).toEqual([
      ["local-dev", "global", null, true],
      ["script-only", "global", null, true],
      ["shared", "profile", "acct-a", false],
      ["team-key", "group", "team", true],
    ]);

    // Update sites without value.
    now = new Date("2026-12-26T10:05:00.000Z");
    const updated = await secrets.set({ name: "shared", profile: "acct-a", sites: ["https://new.example.com"] });
    expect(updated.secret.sites).toEqual(["https://new.example.com"]);
    expect(updated.secret.updatedAt).toBe("2026-12-26T10:05:00.000Z");

    // Resolve follows profile -> group -> global and records lastUsedAt.
    now = new Date("2026-12-26T10:10:00.000Z");
    const r1 = await secrets.resolve("shared", "acct-a");
    expect(r1).toEqual({
      name: "shared",
      value: "profile-val",
      sites: ["https://new.example.com"],
      scope: "profile",
      scopeName: "acct-a",
    });
    expect((await secrets.list({ profile: "acct-a" })).find((s) => s.name === "shared")?.lastUsedAt).toBe("2026-12-26T10:10:00.000Z");

    // Deleting profile's `shared` falls back to group's `shared`.
    await secrets.delete("shared", { profile: "acct-a" });
    expect((await secrets.resolve("shared", "acct-a"))?.value).toBe("group-val");

    // Deleting group's `shared` falls back to global's `shared`.
    await secrets.delete("shared", { group: "team" });
    expect((await secrets.resolve("shared", "acct-a"))?.value).toBe("global-val");

    // Deleting non-existent secret in scope throws not_found (doesn't touch global).
    await expect(secrets.delete("shared", { profile: "acct-a" })).rejects.toThrow(/no secret named shared/);
    expect((await secrets.resolve("shared", "acct-a"))?.value).toBe("global-val");

    // Events never contain any secret value.
    const evs = await repos.events.list({ limit: 100 });
    const secretEvents = evs.filter((e) => e.type.startsWith("secret."));
    expect(secretEvents.length).toBeGreaterThan(0);
    const dumped = JSON.stringify(secretEvents);
    for (const v of ["global-val", "group-val", "profile-val", "team-val", "dev-val", "script-val"]) {
      expect(dumped).not.toContain(v);
    }
    expect(secretEvents.some((e) => e.type === "secret.set" && e.subject === "shared")).toBe(true);
    expect(secretEvents.some((e) => e.type === "secret.deleted" && e.subject === "shared")).toBe(true);
  });

  it("keeps profile secrets across trash and restore, and deletes them on purge or group delete", async () => {
    const { catalog, secrets } = makeFixture();
    await catalog.createGroup("team");
    await catalog.createProfile("acct-a", "team");
    await catalog.createProfile("acct-b", "team");

    await secrets.set({ name: "pw", group: "team", value: "team-secret" });
    await secrets.set({ name: "pw-a", profile: "acct-a", value: "a-secret" });
    await secrets.set({ name: "pw-b", profile: "acct-b", value: "b-secret" });

    // Trash acct-a, restore it: secret comes back!
    const trashA = await catalog.deleteProfile("acct-a");
    await catalog.restore(trashA.id);
    expect((await secrets.resolve("pw-a", "acct-a"))?.value).toBe("a-secret");

    // Trash acct-a again and purge via removeFromTrash: secret is deleted.
    const trashA2 = await catalog.deleteProfile("acct-a");
    await catalog.removeFromTrash(trashA2.id);
    // Recreating profile with same name gets a new id and has no `pw-a`.
    await catalog.createProfile("acct-a", "team");
    expect(await secrets.resolve("pw-a", "acct-a")).toBeNull();

    // Trash acct-b and purge via emptyTrash: secret is deleted.
    await catalog.deleteProfile("acct-b");
    await catalog.emptyTrash();
    expect(await repos.secrets.listByScopes([{ scope: "profile", scopeId: trashA2.id }])).toEqual([]);

    // Trash acct-a and purge via purgeExpired.
    await secrets.set({ name: "pw-exp", profile: "acct-a", value: "exp-secret" });
    const pA = await repos.profiles.byName("acct-a");
    await catalog.deleteProfile("acct-a");
    now = new Date("2027-06-01T00:00:00.000Z");
    await catalog.purgeExpired();
    expect(await repos.secrets.listByScopes([{ scope: "profile", scopeId: pA?.id ?? "" }])).toEqual([]);

    // Delete empty group: group secrets are deleted.
    const g = await repos.groups.byName("team");
    await catalog.deleteGroup("team");
    expect(await repos.secrets.listByScopes([{ scope: "group", scopeId: g?.id ?? "" }])).toEqual([]);
  });

  it("never leaves plaintext secret or key bytes in the database file, its -wal, or a backup", async () => {
    await store.close();
    const paths = homePaths(dir);
    store = await openStore(paths.db);
    repos = createRepos(store.db);

    const { catalog, secrets } = makeFixture();
    await catalog.createGroup("team");
    await catalog.createProfile("acct-a", "team");

    const secretVal = "SUPER_UNIQUE_SECRET_BYTES_987654321";
    await secrets.set({ name: "login", profile: "acct-a", value: secretVal, sites: ["https://app.example.com"] });

    // Read the key bytes from disk so we can assert they aren't in the DB/WAL/backup either.
    const keyText = (await readFile(paths.secretKey, "utf8")).trim();
    const keyRaw = Buffer.from(keyText, "base64");

    // Make a real database backup while WAL is active.
    const rawDb = new DatabaseSync(paths.db);
    let backupPath: string;
    try {
      backupPath = await backupDatabase(rawDb, paths.db, appliedMigrations(rawDb), now);
    } finally {
      rawDb.close();
    }

    const secretBytes = Buffer.from(secretVal, "utf8");
    const keyTextBytes = Buffer.from(keyText, "utf8");
    const filesToScan = [paths.db, `${paths.db}-wal`, backupPath];

    for (const file of filesToScan) {
      let buf: Buffer;
      try {
        buf = await readFile(file);
      } catch {
        continue; // -wal may be absent if checkpointed
      }
      expect(buf.includes(secretBytes), `${file} must not contain secret plaintext`).toBe(false);
      expect(buf.includes(keyRaw), `${file} must not contain raw key bytes`).toBe(false);
      expect(buf.includes(keyTextBytes), `${file} must not contain base64 key text`).toBe(false);
    }

    // Verify decryption still works.
    expect((await secrets.resolve("login", "acct-a"))?.value).toBe(secretVal);
  });

  it("refuses operations when key is wrong or missing while secrets exist", async () => {
    const key1 = randomBytes(KEY_BYTES).toString("base64");
    const key2 = randomBytes(KEY_BYTES).toString("base64");

    const f1 = makeFixture({ envKey: key1 });
    await f1.catalog.createGroup("team");
    await f1.catalog.createProfile("acct-a", "team");
    await f1.secrets.set({ name: "pw", profile: "acct-a", value: "v1" });

    // Wrong key on read and write.
    const fWrong = makeFixture({ envKey: key2 });
    await expect(fWrong.secrets.resolve("pw", "acct-a")).rejects.toThrow(/does not match/);
    await expect(fWrong.secrets.set({ name: "pw2", value: "v2" })).rejects.toThrow(/does not match/);

    // Missing key while secrets exist (no env, no file).
    const fMissing = makeFixture();
    await expect(fMissing.secrets.resolve("pw", "acct-a")).rejects.toThrow(/missing/);
    await expect(fMissing.secrets.set({ name: "pw2", value: "v2" })).rejects.toThrow(/already exist/);
  });
});
