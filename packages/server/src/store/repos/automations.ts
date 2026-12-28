import { AutomationInfo } from "@baton/shared";
import type { Kysely, Selectable } from "kysely";
import type { DB } from "../tables.ts";
import { writeJson } from "./json.ts";

export type AutomationRecord = {
  name: string;
  path: string;
  addedAt: string;
  loadedAt: string;
  info: AutomationInfo | null;
  error: string | null;
};

/** What was read from the file last time. Details saved by an older baton may not fit any more: then they're
 * treated as not read yet, and the next reload (the server does one at start) reads the file again. */
function storedInfo(text: string | null): { info: AutomationInfo | null; stale: boolean } {
  if (text === null) return { info: null, stale: false };
  try {
    const parsed = AutomationInfo.safeParse(JSON.parse(text));
    return parsed.success ? { info: parsed.data, stale: false } : { info: null, stale: true };
  } catch {
    return { info: null, stale: true };
  }
}

const toRecord = (r: Selectable<DB["automations"]>): AutomationRecord => {
  const { info, stale } = storedInfo(r.info);
  return {
    name: r.name,
    path: r.path,
    addedAt: r.added_at,
    loadedAt: r.loaded_at,
    info,
    error: stale ? "saved by an older version of baton: reload it to read the file again" : r.error,
  };
};

export function automationsRepo(db: Kysely<DB>) {
  return {
    async list(): Promise<AutomationRecord[]> {
      return (await db.selectFrom("automations").selectAll().orderBy("name").execute()).map(toRecord);
    },
    async get(name: string): Promise<AutomationRecord | undefined> {
      const row = await db.selectFrom("automations").selectAll().where("name", "=", name).executeTakeFirst();
      return row && toRecord(row);
    },
    async byPath(path: string): Promise<AutomationRecord | undefined> {
      const row = await db.selectFrom("automations").selectAll().where("path", "=", path).executeTakeFirst();
      return row && toRecord(row);
    },
    async put(a: AutomationRecord): Promise<void> {
      const row = {
        name: a.name,
        path: a.path,
        added_at: a.addedAt,
        loaded_at: a.loadedAt,
        info: a.info === null ? null : writeJson(a.info),
        error: a.error,
      };
      const { name: _key, ...rest } = row;
      await db
        .insertInto("automations")
        .values(row)
        .onConflict((oc) => oc.column("name").doUpdateSet(rest))
        .execute();
    },
    async delete(name: string): Promise<void> {
      await db.deleteFrom("automations").where("name", "=", name).execute();
    },
  };
}
