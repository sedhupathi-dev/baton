import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { sql } from "kysely";
import type { Migration, MigrationProvider } from "kysely/migration";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openStore, type StoreOptions } from "./db.ts";
import { migrationProvider } from "./migrations.ts";
import { createRepos } from "./repos/index.ts";
import { TABLES } from "./tables.ts";
import { lockUpgrade } from "./upgrade-lock.ts";

const LAST = "0016_channels";
const NOW = new Date("2026-11-22T10:00:00.000Z");
const STAMP = "20261122T100000.000Z";

/** This version's migrations and some more, as a later version would have. */
const newer = (extra: Record<string, Migration>): MigrationProvider => ({
  getMigrations: async () => ({ ...(await migrationProvider.getMigrations()), ...extra }),
});
const addNotes: Migration = { up: async (db) => void (await sql`CREATE TABLE notes (text TEXT)`.execute(db)) };
const good = newer({ "0016_notes": addNotes });
const bad = newer({
  "0016_notes": addNotes,
  "0016_broken": { up: async (db) => void (await sql`INSERT INTO no_such_table VALUES (1)`.execute(db)) },
});

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "baton-backup-"));
  file = join(dir, "baton.db");
});
afterEach(async () => {
  await chmod(dir, 0o700);
  await rm(dir, { recursive: true, force: true });
});

/** A database of the current version with one group in it. */
async function existing(path = file) {
  const store = await openStore(path);
  await store.db.insertInto("groups").values({ id: "g", name: "team", created_at: "x", settings: "{}" }).execute();
  await store.close();
}

function query(path: string, statement: string) {
  const db = new DatabaseSync(path);
  try {
    return db.prepare(statement).all();
  } finally {
    db.close();
  }
}
const names = (path: string) => query(path, "SELECT name FROM groups ORDER BY name").map((r) => r.name);
const migrated = (path: string) => query(path, "SELECT name FROM kysely_migration ORDER BY name").map((r) => r.name);
const hasNotes = (path: string) => query(path, "SELECT 1 FROM sqlite_master WHERE name = 'notes'").length > 0;
const backups = async (folder = dir) => (await readdir(folder)).filter((n) => n.startsWith("baton.db.bak-")).sort();

/** Upgrades and closes; returns the backup paths that were reported. */
async function upgrade(options: StoreOptions = {}, path = file) {
  const reported: string[] = [];
  const store = await openStore(path, { migrations: good, now: () => NOW, onBackup: (p) => reported.push(p), ...options });
  await store.close();
  return reported;
}

describe("backup before upgrading", () => {
  it("makes none for a new, empty, in-memory or up-to-date database", async () => {
    let asked = 0;
    const options = { migrations: migrationProvider, beforeUpgrade: async () => void asked++ };
    expect(await upgrade(options)).toEqual([]); // new
    expect(await upgrade(options)).toEqual([]); // nothing pending
    const empty = join(dir, "empty.db");
    await writeFile(empty, "");
    expect(await upgrade({ ...options, migrations: good }, empty)).toEqual([]);
    expect(await upgrade({ ...options, migrations: good }, ":memory:")).toEqual([]);
    expect(await backups()).toEqual([]);
    expect(asked).toBe(0);
  });

  it.each([0, 0o277])("makes one checked copy of the old database, mode 0600 with umask %i", async (mask) => {
    await existing();
    const before = process.umask(mask);
    let reported: string[];
    try {
      reported = await upgrade();
    } finally {
      process.umask(before);
    }
    const name = `baton.db.bak-${LAST}-${STAMP}`;
    expect(await backups()).toEqual([name]); // and no temporary file or journal left
    expect(reported).toEqual([join(dir, name)]);
    expect((await stat(join(dir, name))).mode & 0o777).toBe(0o600);
    expect(query(join(dir, name), "PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }]);
    expect(names(join(dir, name))).toEqual(["team"]);
    expect(hasNotes(join(dir, name))).toBe(false);
    expect(hasNotes(file)).toBe(true);
  });

  it("has what was committed but is still only in the WAL", async () => {
    await existing();
    const other = new DatabaseSync(file);
    try {
      other.exec("PRAGMA wal_autocheckpoint = 0; INSERT INTO groups VALUES ('g2', 'late', 'x', '{}')");
      expect((await stat(`${file}-wal`)).size).toBeGreaterThan(0);
      const [backup = ""] = await upgrade();
      expect(names(backup)).toEqual(["late", "team"]);
    } finally {
      other.close();
    }
  });

  it("works with spaces and quotes in the path", async () => {
    const folder = join(dir, `my "baton" o'home`);
    await mkdir(folder);
    await existing(join(folder, "baton.db"));
    const [backup = ""] = await upgrade({}, join(folder, "baton.db"));
    expect(names(backup)).toEqual(["team"]);
  });

  it("gives two upgrades at the same moment different names", async () => {
    await existing();
    for (let i = 0; i < 2; i++) await upgrade({ migrations: bad }).catch(() => {});
    expect(await backups()).toEqual([`baton.db.bak-${LAST}-${STAMP}`, `baton.db.bak-${LAST}-${STAMP}-2`]);
  });

  it("removes what a crash left of an unfinished copy", async () => {
    await existing();
    for (const suffix of ["", "-journal"]) await writeFile(`${file}.bak-tmp-0123456789abcdef${suffix}`, "half");
    await upgrade();
    expect(await backups()).toEqual([`baton.db.bak-${LAST}-${STAMP}`]);
  });
});

describe("an upgrade that can't happen", () => {
  const untouched = () => {
    expect(names(file)).toEqual(["team"]);
    expect(migrated(file).at(-1)).toBe(LAST);
    expect(hasNotes(file)).toBe(false);
  };

  it.skipIf(process.getuid?.() === 0)("doesn't migrate when the copy can't be written", async () => {
    await existing();
    const other = new DatabaseSync(file); // keeps the -wal and -shm files there
    try {
      other.exec("SELECT * FROM groups");
      await chmod(dir, 0o500);
      await expect(upgrade()).rejects.toThrow(/could not back up.*not changed.*Free disk space/s);
      await chmod(dir, 0o700);
    } finally {
      other.close();
    }
    untouched();
    expect(await backups()).toEqual([]);
  });

  it("doesn't migrate, or keep the copy, when the database is damaged", async () => {
    await existing();
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE big (x TEXT)");
    for (let i = 0; i < 200; i++) db.prepare("INSERT INTO big VALUES (?)").run("y".repeat(500));
    const size = Number(db.prepare("PRAGMA page_size").get()?.page_size);
    const page = Number(db.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'big'").get()?.rootpage);
    db.close();
    const handle = await open(file, "r+");
    await handle.write(Buffer.alloc(size, 0xab), 0, size, (page - 1) * size);
    await handle.close();
    await expect(upgrade()).rejects.toThrow(/could not back up.*repair/s);
    untouched();
    expect(await backups()).toEqual([]);
  });

  it("says what to do when the file isn't a database", async () => {
    await writeFile(file, "not a database, but longer than a header".repeat(10));
    await expect(upgrade()).rejects.toThrow(/could not read the database.*restore a backup/s);
  });

  it("throws away a copy that doesn't match the database", async () => {
    await existing();
    // Another process upgrades between our reading the schema and the copy.
    const beforeUpgrade = async () => void query(file, "INSERT INTO kysely_migration VALUES ('0016_notes', 'x')");
    const error = await upgrade({ beforeUpgrade }).catch((e: Error) => e);
    expect(String(error)).toContain("doesn't match");
    expect(String(error)).not.toContain("not changed"); // something else did change it
    expect(await backups()).toEqual([]);
  });

  it("leaves everything alone when the caller refuses", async () => {
    await existing();
    await expect(upgrade({ beforeUpgrade: () => Promise.reject(new Error("not now")) })).rejects.toThrow("not now");
    untouched();
    expect(await backups()).toEqual([]);
  });

  it("rolls every pending migration back when one fails, and names the backup, which restores", async () => {
    await existing();
    const error = await upgrade({ migrations: bad }).catch((e: Error) => e);
    const name = `baton.db.bak-${LAST}-${STAMP}`;
    expect(String(error)).toContain("0016_broken");
    expect(String(error)).toContain(join(dir, name));
    untouched(); // 0008 had worked, and is gone with the rest
    await writeFile(file, await readFile(join(dir, name)));
    untouched();
    await upgrade();
    expect(hasNotes(file)).toBe(true);
  });

  it("leaves the old schema, or the new one, when the process is killed during a migration", async () => {
    await existing();
    const script = `
      import { openStore } from ${JSON.stringify(fileURLToPath(new URL("./db.ts", import.meta.url)))};
      import { migrationProvider } from ${JSON.stringify(fileURLToPath(new URL("./migrations.ts", import.meta.url)))};
      const real = await migrationProvider.getMigrations();
      const exec = (db, text) => db.executeQuery({ sql: text, parameters: [], query: { kind: "RawNode" } });
      await openStore(process.argv[1], { migrations: { getMigrations: async () => ({ ...real,
        "0016_notes": { up: (db) => exec(db, "CREATE TABLE notes (text TEXT)") },
        "0016_kill": { up: async () => process.kill(process.pid, "SIGKILL") },
      }) } });`;
    const run = promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, file], {
      cwd: fileURLToPath(new URL(".", import.meta.url)),
    });
    await expect(run).rejects.toMatchObject({ signal: "SIGKILL" });
    untouched();
    expect(await backups()).toHaveLength(1);
    await upgrade({ lockWaitMs: 0 }); // the dead process's lock is gone with it
    expect(hasNotes(file)).toBe(true);
  });

  it("doesn't claim the database is unchanged when it can't be sure", async () => {
    await existing();
    const halfDone: Migration = {
      async up(db) {
        await sql`INSERT INTO kysely_migration VALUES ('0016_notes', 'x')`.execute(db);
        await sql`COMMIT`.execute(db);
        throw new Error("boom");
      },
    };
    const error = await upgrade({ migrations: newer({ "0016_notes": halfDone }) }).catch((e: Error) => e);
    expect(String(error)).toContain("Check the database before using it");
    expect(String(error)).not.toContain("not changed");
  });

  it("refuses a database from a newer version, pointing to the backups", async () => {
    await existing();
    await upgrade();
    const count = (await backups()).length;
    await expect(upgrade({ migrations: migrationProvider })).rejects.toThrow(/newer baton.*0016_notes.*Upgrading and going back/s);
    expect(await backups()).toHaveLength(count);
    expect(hasNotes(file)).toBe(true);
  });

  it("never migrates or creates a database when told not to", async () => {
    const options = { migrate: false, migrations: good };
    await expect(upgrade(options)).rejects.toThrow(/no database/);
    expect(await readdir(dir)).toEqual([]);
    await existing();
    await expect(upgrade(options)).rejects.toThrow(/isn't upgraded yet.*0016_notes/);
    untouched();
    expect(await backups()).toEqual([]);
    await expect(upgrade({ migrate: false, migrations: migrationProvider })).resolves.toEqual([]);
  });
});

describe("two upgrades at once", () => {
  it("lets the second one wait, then carry on with no backup of its own", async () => {
    await existing();
    let entered = () => {};
    let go = () => {};
    const inside = new Promise<void>((resolve) => (entered = resolve));
    const gate = new Promise<void>((resolve) => (go = resolve));
    const first = upgrade({
      beforeUpgrade: () => {
        entered();
        return gate;
      },
    });
    await inside;
    let asked = false;
    let done = false;
    const second = upgrade({
      beforeUpgrade: async () => {
        asked = true;
      },
    }).finally(() => (done = true));
    await new Promise((r) => setTimeout(r, 300)); // timers run while it waits
    expect(done).toBe(false);
    go();
    expect(await first).toHaveLength(1);
    expect(await second).toEqual([]);
    expect(asked).toBe(false);
    expect(await backups()).toHaveLength(1);
    expect(hasNotes(file)).toBe(true);
  });

  it("works across processes, for an existing database and a new one", async () => {
    const script = `
      import { openStore } from ${JSON.stringify(fileURLToPath(new URL("./db.ts", import.meta.url)))};
      import { migrationProvider } from ${JSON.stringify(fileURLToPath(new URL("./migrations.ts", import.meta.url)))};
      const real = await migrationProvider.getMigrations();
      const slow = async (db) => {
        await db.schema.createTable("notes").addColumn("text", "text").execute();
        await new Promise((r) => setTimeout(r, 1000));
      };
      await (await openStore(process.argv[1], {
        migrations: { getMigrations: async () => ({ ...real, "0016_notes": { up: slow } }) },
      })).close();`;
    const start = (path: string) =>
      promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, path], {
        cwd: fileURLToPath(new URL(".", import.meta.url)),
      });
    await existing();
    await Promise.all([start(file), start(file), start(file)]);
    expect(hasNotes(file)).toBe(true);
    expect(await backups()).toHaveLength(1);
    const fresh = join(dir, "new.db");
    await Promise.all([start(fresh), start(fresh), start(fresh)]);
    expect(hasNotes(fresh)).toBe(true);
  }, 20_000); // six processes and two slow upgrades: over 5 s on a busy machine

  it("gives up after a while, and leaves the other one's unfinished copy alone", async () => {
    await existing();
    const unfinished = `baton.db.bak-tmp-0123456789abcdef`;
    await writeFile(join(dir, unfinished), "half");
    const release = await lockUpgrade(file);
    try {
      const error = await upgrade({ lockWaitMs: 200 }).catch((e: Error) => e);
      expect(String(error)).toMatch(/another baton is upgrading this database/);
      expect(String(error)).not.toContain("not changed");
      expect(await backups()).toEqual([unfinished]);
      expect(hasNotes(file)).toBe(false);
    } finally {
      release();
    }
  });
});

describe("how many backups are kept", () => {
  const older = (migration: string, day: number) => `baton.db.bak-${migration}-202601${String(day).padStart(2, "0")}T000000.000Z`;
  const others = ["baton.db.bak", "baton.db.bak-mine", "baton.db.old", "server.json", `other.db.bak-${LAST}-${STAMP}`];
  const put = async (list: string[]) => {
    for (const name of list) await writeFile(join(dir, name), "x");
  };

  it("keeps the newest 3 after an upgrade, and touches nothing else", async () => {
    await existing();
    await put([...others, older("0005_scheduler", 1), older("0006_pace", 2), older("0006_pace", 3), older(LAST, 4)]);
    await upgrade();
    const kept = [older("0006_pace", 3), older(LAST, 4), `baton.db.bak-${LAST}-${STAMP}`];
    expect(await readdir(dir)).toEqual(expect.arrayContaining([...others, ...kept]));
    expect(await backups()).toEqual([...kept, "baton.db.bak", "baton.db.bak-mine"].filter((n) => n.includes("bak-")).sort());
  });

  it("keeps the one just made even when the others claim to be newer", async () => {
    await existing();
    await put([1, 2, 3].map((d) => older(LAST, d).replace("2026", "2030")));
    const [made = ""] = await upgrade();
    expect((await stat(made)).size).toBeGreaterThan(1);
    expect(await backups()).toHaveLength(3);
  });

  it.each(["/./", "//"])("counts the one just made once when the path is spelled with %s", async (separator) => {
    await existing();
    await put([1, 2, 3].map((d) => older(LAST, d).replace("2026", "2030")));
    const [made = ""] = await upgrade({}, `${dir}${separator}baton.db`);
    expect((await stat(made)).size).toBeGreaterThan(1);
    expect(await backups()).toHaveLength(3);
  });

  it("doesn't pile up while an upgrade keeps failing, and keeps other migrations' backups until one works", async () => {
    await existing();
    const earlier = [1, 2, 3, 4].map((d) => older("0006_pace", d));
    await put(earlier);
    for (let i = 0; i < 6; i++) await upgrade({ migrations: bad, now: () => new Date(NOW.getTime() + i * 1000) }).catch(() => {});
    const now = await backups();
    expect(now.filter((n) => n.includes(LAST))).toHaveLength(3);
    expect(now).toEqual(expect.arrayContaining(earlier));
    expect(now).toHaveLength(7);
  });
});

describe("a 0.2.0 database", () => {
  const NEW_TABLES = ["audit", "channels", "links", "messages", "run_stats", "run_spans", "secrets", "users"];
  const OLD_TABLES = [...Object.keys(TABLES).filter((t) => !NEW_TABLES.includes(t)), "admin"];
  const rows = (path: string, tables: readonly string[] = Object.keys(TABLES)) =>
    Object.fromEntries(tables.map((t) => [t, query(path, `SELECT * FROM "${t}" ORDER BY 1`)]));

  it("upgrades with every row intact", async () => {
    const db = new DatabaseSync(file);
    db.exec("PRAGMA journal_mode = WAL");
    db.exec(await readFile(new URL("./fixtures/baton-0.2.0.sql", import.meta.url), "utf8"));
    db.close();
    const before = rows(file, OLD_TABLES);
    for (const [table, list] of Object.entries(before)) expect(list.length, table).toBeGreaterThan(0);
    expect(migrated(file).at(-1)).toBe("0007_handover_at_end");

    const [backup = ""] = await upgrade();
    // The admin password becomes the user `admin`, who owns the tokens; the old table is gone.
    const { admin: _, ...kept } = before;
    const [{ password_hash } = {}] = (before.admin ?? []) as { password_hash?: string }[];
    const users = rows(file, ["users"]).users as { id: string }[];
    expect(users).toEqual([expect.objectContaining({ name: "admin", role: "admin", password_hash, disabled_at: null })]);
    const expectedAfter = {
      ...kept,
      users,
      runs: (before.runs ?? []).map((r) => ({ ...(r as Record<string, unknown>), request_key: null })),
      tokens: (before.tokens ?? []).map((t) => ({
        ...(t as Record<string, unknown>),
        scope: "full",
        user_id: users[0]?.id,
        kind: "api",
        session_since: null,
      })),
      run_stats: [],
      run_spans: [],
      secrets: [],
      audit: [],
      links: [],
      channels: [],
      messages: [],
    };
    expect(rows(file)).toEqual(expectedAfter);
    expect(rows(backup, OLD_TABLES)).toEqual(before);
    expect(migrated(file).at(-1)).toBe("0016_notes");
    expect(query(file, "PRAGMA foreign_key_check")).toEqual([]);

    // And the server can read them: what a real 0.2.0 wrote fits the schemas the repos check.
    const store = await openStore(file, { migrations: good });
    const {
      runs,
      stats,
      hooks,
      browsers,
      automations,
      events,
      groups,
      profiles,
      tokens,
      users: accounts,
      trash,
      settings,
    } = createRepos(store.db);
    try {
      for (const list of [runs, hooks, browsers, automations, events, groups, profiles, tokens, accounts, trash])
        expect(await list.list()).not.toEqual([]);
      for (const r of await runs.list()) expect(await stats.get(r.id)).toBeNull();
      await settings.getGlobal();
    } finally {
      await store.close();
    }
  });
});

describe("going back, as docs/server-setup.md says", () => {
  it("gives back the old data, with the newer -wal out of the way", async () => {
    await existing();
    const [backup = ""] = await upgrade();
    const newerProcess = new DatabaseSync(file);
    newerProcess.exec("PRAGMA wal_autocheckpoint = 0; INSERT INTO groups VALUES ('g2', 'newer', 'x', '{}')");
    // As after a power cut: the newer database still has its -wal and -shm.
    const left = await Promise.all(["", "-wal", "-shm"].map(async (s) => [s, await readFile(file + s)] as const));
    newerProcess.close();
    for (const [suffix, data] of left) await writeFile(file + suffix, data);

    const docs = await readFile(new URL("../../../../docs/server-setup.md", import.meta.url), "utf8");
    const steps = docs.split("## Upgrading and going back")[1]?.match(/```sh\n(.*?)```/s)?.[1] ?? "";
    expect(steps).toContain("backup=");
    const script = steps.replace(/backup=baton\S+/, `backup='${backup}'`);
    await promisify(execFile)("bash", ["-eu", "-c", script], { env: { ...process.env, BATON_HOME: dir } });

    expect((await stat(file)).mode & 0o777).toBe(0o600);
    await upgrade({ migrations: migrationProvider }); // the older version starts
    expect(names(file)).toEqual(["team"]);
    const aside = (await readdir(dir)).find((n) => n.startsWith("before-restore-")) ?? "";
    expect(await readdir(join(dir, aside))).toEqual(expect.arrayContaining(["baton.db", "baton.db-wal", "baton.db-shm"]));
  });
});
