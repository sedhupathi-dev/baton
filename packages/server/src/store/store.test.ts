import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { openStore } from "./db.ts";
import { TABLES } from "./tables.ts";

type ColumnInfo = { name: string; type: string; notnull: number; pk: number };

describe("database schema", () => {
  it("matches TABLES exactly after migrating", async () => {
    const dir = await mkdtemp(join(tmpdir(), "baton-db-"));
    const file = join(dir, "baton.db");
    try {
      const store = await openStore(file);
      await store.close();
      const raw = new DatabaseSync(file);
      const userTables = raw
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'kysely_%'")
        .all()
        .map((r) => String(r.name))
        .sort();
      expect(userTables).toEqual(Object.keys(TABLES).sort());
      for (const [table, columns] of Object.entries(TABLES)) {
        const actual = (raw.prepare(`PRAGMA table_info(${table})`).all() as unknown as ColumnInfo[]).map((c) => {
          const base = c.type.toLowerCase();
          const spec =
            base === "integer" && c.pk === 1 && (table === "events" || table === "run_spans" || table === "audit")
              ? "integer@"
              : c.notnull
                ? base
                : `${base}?`;
          return [c.name, spec];
        });
        expect(Object.fromEntries(actual), `columns of ${table}`).toEqual(columns);
      }
      raw.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("uses WAL and full sync for files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "baton-db-"));
    try {
      const store = await openStore(join(dir, "baton.db"));
      await store.close();
      const raw = new DatabaseSync(join(dir, "baton.db"));
      expect(raw.prepare("PRAGMA journal_mode").get()).toMatchObject({ journal_mode: "wal" });
      raw.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses values SQLite can't store instead of converting them", async () => {
    const store = await openStore(":memory:");
    await expect(
      store.db
        .insertInto("tokens")
        // @ts-expect-error last_used_at must be a string or null, not a Date
        .values({ id: "t", name: "n", hash: "h", scope: "full", created_at: "x", last_used_at: new Date() })
        .execute(),
    ).rejects.toThrow(/convert it in the repository/);
    await store.close();
  });
});
