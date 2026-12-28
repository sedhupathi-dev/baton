/** Upgrading a home through `init` and `serve`. The database starts one real migration behind. */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, open, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { MigrationProvider } from "kysely/migration";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startServer } from "./app.ts";
import { tokenHash } from "./auth/secrets.ts";
import { authService } from "./auth/service.ts";
import { stopWatchdogs } from "./browser/watchdog.ts";
import { type HomePaths, homePaths } from "./config/home.ts";
import { runInit } from "./init.ts";
import { openStore } from "./store/db.ts";
import { migrationProvider } from "./store/migrations.ts";
import { createRepos } from "./store/repos/index.ts";
import { testAudit } from "./testing/audit.ts";

const LAST = "0016_channels";
/** Only the migrations before `first`: the database as the version before it left it. */
const before = (first: string): MigrationProvider => ({
  getMigrations: async () => Object.fromEntries(Object.entries(await migrationProvider.getMigrations()).filter(([name]) => name < first)),
});
const USERS = "0012_users";
const previous = before(USERS);

let home: string;
let paths: HomePaths;
let children: ChildProcess[];
let log: string[];
let listener: Server | undefined;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "baton-upgrade-"));
  paths = homePaths(home);
  children = [];
  log = [];
  listener = undefined;
});
afterEach(async () => {
  listener?.close();
  for (const child of children) child.kill("SIGKILL");
  await stopWatchdogs(home);
  await rm(home, { recursive: true, force: true });
});

function start(args: string[]) {
  const child = spawn(process.execPath, args, { stdio: "ignore" });
  children.push(child);
  return child;
}

/** A home as the previous version left it, with a browser open and that version's watchdog running. */
async function previousHome() {
  await (await openStore(paths.db, { migrations: previous })).close();
  const profile = join(paths.profiles, "a");
  // Stands for Chrome: baton knows its browsers by these two flags.
  const browser = start(["-e", "setInterval(() => {}, 1000)", "--", `--user-data-dir=${profile}`, "--remote-debugging-port=41000"]);
  const at = "2099-01-01T00:00:00.000Z";
  const db = new DatabaseSync(paths.db);
  db.exec(`INSERT INTO groups VALUES ('g', 'team', '${at}', '{}');
    INSERT INTO profiles VALUES ('a', 'acct-a', 'g', '${at}', '{}');
    INSERT INTO browsers VALUES ('a', 'open', ${browser.pid}, 41000, 99, '${at}', 0, '[]', NULL, '${at}', 0);`);
  db.close();
  await mkdir(join(home, "dist"));
  await writeFile(join(home, "dist", "watchdog.js"), "setInterval(() => {}, 1000);");
  const watchdog = start([join(home, "dist", "watchdog.js"), home]);
  await writeFile(paths.watchdogPid, String(watchdog.pid));
  await expect.poll(() => readFile(`/proc/${watchdog.pid}/cmdline`, "utf8")).toContain("watchdog.js");
  return { browser, watchdog };
}

const migrated = () => {
  const db = new DatabaseSync(paths.db);
  try {
    return db.prepare("SELECT name FROM kysely_migration ORDER BY name").all().at(-1)?.name;
  } finally {
    db.close();
  }
};
const backups = async () => (await readdir(home)).filter((n) => n.startsWith("baton.db.bak-"));
const running = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;

/** Waits until watchdog.pid names a running watchdog of this version. */
async function newWatchdog(old: ChildProcess) {
  await expect
    .poll(async () => {
      const pid = Number(await readFile(paths.watchdogPid, "utf8"));
      return pid !== old.pid && (await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")).includes("watchdog-main.ts");
    })
    .toBe(true);
}

const init = () => runInit({ home, password: "a long password", log: (l) => log.push(l) });
const serve = () =>
  startServer({
    home,
    host: "127.0.0.1",
    port: 0,
    log: (l) => log.push(l),
    display: { ensure: async () => ({ kind: "xvfb", display: 99 }) },
  });

describe.each([
  ["init", async () => void (await init())],
  ["serve", async () => (await serve()).stop()],
])("upgrading through `baton %s`", (_, upgrade) => {
  it("backs up, replaces the old watchdog, and leaves the browser running", async () => {
    const { browser, watchdog } = await previousHome();
    await upgrade();
    const [backup = ""] = await backups();
    expect(await backups()).toHaveLength(1);
    expect((await stat(join(home, backup))).mode & 0o777).toBe(0o600);
    expect(log.filter((l) => l.includes(join(home, backup)))).toHaveLength(1);
    expect(migrated()).toBe(LAST);
    await expect.poll(() => running(watchdog)).toBe(false);
    await newWatchdog(watchdog);
    expect(running(browser)).toBe(true);
  });

  it("starts a watchdog even when there was none to stop, as after a failed first try", async () => {
    const { watchdog } = await previousHome();
    watchdog.kill("SIGKILL");
    await expect.poll(() => running(watchdog)).toBe(false);
    await upgrade();
    await newWatchdog(watchdog);
  });

  it("doesn't touch anything while another server has this home", async () => {
    const { watchdog } = await previousHome();
    listener = createServer((s) => s.end());
    await new Promise<void>((resolve) => listener?.listen(paths.socket, resolve));
    await expect(upgrade()).rejects.toThrow(/already running with this home.*stop that server/);
    expect(migrated()).toBe("0011_secrets");
    expect(await backups()).toEqual([]);
    expect(running(watchdog)).toBe(true);
  });

  it("says browsers aren't watched when the backup fails after the watchdog was stopped", async () => {
    const { watchdog } = await previousHome();
    // Damage one table's page: the copy fails on it, after the watchdog was stopped.
    const db = new DatabaseSync(paths.db);
    const size = Number(db.prepare("PRAGMA page_size").get()?.page_size);
    const page = Number(db.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'tokens'").get()?.rootpage);
    db.close();
    const handle = await open(paths.db, "r+");
    await handle.write(Buffer.alloc(size, 0xab), 0, size, (page - 1) * size);
    await handle.close();
    await expect(upgrade()).rejects.toThrow(/could not back up.*aren't watched/s);
    await expect.poll(() => running(watchdog)).toBe(false);
    expect(await backups()).toEqual([]);
    expect(existsSync(paths.db)).toBe(true);
  });
});

describe("old uploads and downloads of a 0.2.0 install", () => {
  it("are there after the first two starts, and go once they were kept long enough after the upgrade", async () => {
    await (await openStore(paths.db, { migrations: before("0008_request_key") })).close();
    const old = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000);
    const files = [join(paths.downloads, "p1", "report.csv"), join(paths.uploads, "acct-a", "u1", "photo.png")];
    for (const file of files) {
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, "x");
      await utimes(file, old, old);
      await utimes(join(file, ".."), old, old);
    }
    for (let i = 0; i < 2; i++) await (await serve()).stop();
    expect(files.map((f) => existsSync(f))).toEqual([true, true]);
    expect(log.filter((l) => /old files in uploads\/ and downloads\/ \(2\) will be deleted after .* retentionDays/.test(l))).toHaveLength(
      2,
    );

    const db = new DatabaseSync(paths.db);
    db.prepare("UPDATE kysely_migration SET timestamp = ?").run(old.toISOString());
    db.close();
    await (await serve()).stop();
    expect(files.map((f) => existsSync(f))).toEqual([false, false]);
  }, 60_000);
});

describe("old files copied into a new home", () => {
  it("are kept as long, counted from its first start, and then go", async () => {
    const file = join(paths.downloads, "p1", "report.csv");
    const old = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000);
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, "x");
    await utimes(file, old, old);
    await (await serve()).stop();
    expect(existsSync(file)).toBe(true);
    const db = new DatabaseSync(paths.db);
    db.prepare("UPDATE kysely_migration SET timestamp = ?").run(old.toISOString());
    db.close();
    await (await serve()).stop();
    expect(existsSync(file)).toBe(false);
  }, 60_000);
});

describe("existing tokens across migration 0010", () => {
  it("gives pre-existing tokens full scope and keeps all rights after upgrade", async () => {
    const { tokenHash } = await import("./auth/secrets.ts");
    const { createClient } = await import("@baton/shared");
    await (await openStore(paths.db, { migrations: previous })).close();
    const rawSecret = "bt_preexisting_full_token";
    const at = "2026-01-01T00:00:00.000Z";
    const db = new DatabaseSync(paths.db);
    db.exec(`INSERT INTO tokens (id, name, hash, created_at, last_used_at)
      VALUES ('tok-old', 'legacy-cli', '${tokenHash(rawSecret)}', '${at}', NULL);`);
    db.close();

    const runningServer = await serve();
    try {
      // Enable remoteApi via local socket, then verify the old token has full scope and full rights over HTTP.
      const { localClient } = await import("@baton/shared/socket");
      const local = localClient(paths.socket);
      await local.call("settings.patch", { body: { set: { remoteApi: true } } });

      const listed = await local.call("tokens.list");
      expect(listed).toEqual([expect.objectContaining({ id: "tok-old", name: "legacy-cli", scope: "full" })]);

      const remote = createClient({ url: runningServer.url, token: rawSecret });
      // Admin-only routes still work for the pre-existing token.
      expect((await remote.call("settings.get")).effective.remoteApi).toBe(true);
      expect(await remote.call("tokens.list")).toHaveLength(1);
    } finally {
      await runningServer.stop();
    }
  });
});

describe("migration 0011_secrets on a database with data", () => {
  it("preserves existing groups, profiles, and tokens while enabling secrets storage", async () => {
    await (await openStore(paths.db, { migrations: before("0011_secrets") })).close();
    const at = "2026-01-01T00:00:00.000Z";
    const db = new DatabaseSync(paths.db);
    db.exec(`INSERT INTO groups VALUES ('g1', 'team', '${at}', '{}');
      INSERT INTO profiles VALUES ('p1', 'acct-a', 'g1', '${at}', '{}');`);
    db.close();

    const runningServer = await serve();
    try {
      const { localClient } = await import("@baton/shared/socket");
      const local = localClient(paths.socket);
      expect((await local.call("groups.list")).map((g) => g.name)).toEqual(["team"]);
      expect((await local.call("profiles.list", {})).map((p) => p.name)).toEqual(["acct-a"]);

      const saved = await local.call("secrets.set", {
        body: { name: "login-pass", profile: "acct-a", value: "post-upgrade-secret", sites: ["https://app.example.com"] },
      });
      expect(saved.secret.name).toBe("login-pass");
      expect(await local.call("secrets.list", { query: { profile: "acct-a" } })).toHaveLength(1);
    } finally {
      await runningServer.stop();
    }
  });
});

describe("migration 0012_users", () => {
  const at = "2026-01-01T00:00:00.000Z";
  const password = "an old password";
  const secrets = { cli: "bt_old_cli", agent: "bt_old_agent", web: "bt_old_browser" };

  const query = <T>(sql: string): T[] => {
    const db = new DatabaseSync(paths.db);
    try {
      return db.prepare(sql).all() as T[];
    } finally {
      db.close();
    }
  };
  const insertTokens = async (scoped: boolean) => {
    const { tokenHash } = await import("./auth/secrets.ts");
    const db = new DatabaseSync(paths.db);
    const rows = [
      ["t-cli", "cli", secrets.cli, "full"],
      ["t-web", "web · Firefox on Linux", secrets.web, "full"],
      ...(scoped ? [["t-agent", "helper", secrets.agent, "agent"]] : []),
    ] as const;
    for (const [id, name, secret, scope] of rows) {
      db.prepare("INSERT INTO tokens (id, name, hash, created_at, last_used_at) VALUES (?, ?, ?, ?, NULL)").run(
        id,
        name,
        tokenHash(secret),
        at,
      );
      if (scoped) db.prepare("UPDATE tokens SET scope = ? WHERE id = ?").run(scope, id);
    }
    db.close();
  };

  it("keeps the password, signed-in browsers and tokens of a 0.2.0 install working", async () => {
    const { hashPassword } = await import("./auth/secrets.ts");
    const { createClient } = await import("@baton/shared");
    const { localClient } = await import("@baton/shared/socket");
    const db = new DatabaseSync(paths.db);
    db.exec(await readFile(new URL("./store/fixtures/baton-0.2.0.sql", import.meta.url), "utf8"));
    // The fixture's hashes are stand-ins: give it a real password, and drop its open browser.
    db.prepare("UPDATE admin SET password_hash = ?").run(await hashPassword(password));
    db.exec("DELETE FROM browsers");
    db.close();
    await insertTokens(false);

    const server = await serve();
    try {
      await localClient(paths.socket).call("settings.patch", { body: { set: { remoteApi: true } } });
      const session = await fetch(`${server.url}/api/session`, { headers: { cookie: `baton_session=${secrets.web}` } });
      expect(await session.json()).toMatchObject({ signedIn: true });
      for (const token of [secrets.cli, secrets.web])
        expect((await createClient({ url: server.url, token }).call("settings.get")).effective.maxBrowsers).toBe(3);
      const signedIn = await createClient({ url: server.url }).call("tokens.create", { body: { name: "again", password } });
      expect(signedIn.scope).toBe("full");
    } finally {
      await server.stop();
    }
    expect(query("SELECT name, role, disabled_at FROM users")).toEqual([{ name: "admin", role: "admin", disabled_at: null }]);
    expect(
      query("SELECT t.id, t.kind, u.name FROM tokens t JOIN users u ON u.id = t.user_id WHERE t.id != 't1' ORDER BY t.id LIMIT 3"),
    ).toEqual(
      expect.arrayContaining([
        { id: "t-cli", kind: "api", name: "admin" },
        { id: "t-web", kind: "session", name: "admin" },
      ]),
    );
    expect(query("SELECT name FROM sqlite_master WHERE name = 'admin'")).toEqual([]);
  });

  it("makes no user without a password, and keeps tokens made on the machine itself", async () => {
    await (await openStore(paths.db, { migrations: previous })).close();
    await insertTokens(true);
    await (await openStore(paths.db)).close();
    expect(query("SELECT * FROM users")).toEqual([]);
    expect(query("SELECT id, user_id, kind, scope FROM tokens ORDER BY id")).toEqual([
      { id: "t-agent", user_id: null, kind: "api", scope: "agent" },
      { id: "t-cli", user_id: null, kind: "api", scope: "full" },
      { id: "t-web", user_id: null, kind: "session", scope: "full" },
    ]);
  });

  it("leaves the database as it was when it stops in the middle, and works the next time", async () => {
    await (await openStore(paths.db, { migrations: previous })).close();
    await insertTokens(true);
    const crashing: MigrationProvider = {
      getMigrations: async () => {
        const all = await migrationProvider.getMigrations();
        const users = all[USERS];
        if (!users) throw new Error("no migration");
        return {
          ...all,
          [USERS]: {
            async up(db) {
              await users.up(db);
              throw new Error("power cut");
            },
          },
        };
      },
    };
    await expect(openStore(paths.db, { migrations: crashing })).rejects.toThrow(/power cut/);
    expect(migrated()).toBe("0011_secrets");
    expect(query("SELECT name FROM sqlite_master WHERE name = 'users'")).toEqual([]);
    await (await openStore(paths.db)).close();
    expect(migrated()).toBe(LAST);
    expect(query("SELECT id FROM tokens")).toHaveLength(3);
  });
});

describe("migration 0013_sessions", () => {
  it("keeps everybody signed in: old sessions count from the upgrade", async () => {
    await (await openStore(paths.db, { migrations: before("0013_sessions") })).close();
    const db = new DatabaseSync(paths.db);
    const old = "2020-01-01T00:00:00.000Z";
    db.exec(`INSERT INTO users VALUES ('u', 'olive', 'x', 'admin', '${old}', NULL);
      INSERT INTO tokens (id, name, hash, scope, created_at, last_used_at, user_id, kind)
      VALUES ('s', 'web · browser', '${tokenHash("bt_session")}', 'full', '${old}', '${old}', 'u', 'session'),
             ('a', 'ci', '${tokenHash("bt_api")}', 'full', '${old}', NULL, 'u', 'api');`);
    db.close();
    const store = await openStore(paths.db);
    try {
      let now = new Date();
      const auth = authService(createRepos(store.db), { now: () => now }, { has: () => true }, testAudit(store.db));
      await auth.recheck();
      expect(await auth.check("bt_session", { outside: true })).toMatchObject({ id: "s" });
      now = new Date(now.getTime() + 31 * 24 * 60 * 60 * 1000);
      expect(await auth.check("bt_session")).toBeNull();
      expect(await auth.check("bt_api")).toMatchObject({ id: "a" });
    } finally {
      await store.close();
    }
  });
});
