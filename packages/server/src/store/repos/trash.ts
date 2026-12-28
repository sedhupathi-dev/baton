import { ScopedOverrides } from "@baton/shared";
import type { Kysely, Selectable } from "kysely";
import type { DB } from "../tables.ts";
import { readJson, writeJson } from "./json.ts";

export type TrashRecord = {
  id: string;
  profileId: string;
  profileName: string;
  groupName: string;
  settings: ScopedOverrides;
  path: string;
  deletedAt: string;
  purgeAfter: string;
};

const toRecord = (r: Selectable<DB["trash"]>): TrashRecord => ({
  id: r.id,
  profileId: r.profile_id,
  profileName: r.profile_name,
  groupName: r.group_name,
  settings: readJson(ScopedOverrides, r.settings, "trashed profile settings"),
  path: r.path,
  deletedAt: r.deleted_at,
  purgeAfter: r.purge_after,
});

export function trashRepo(db: Kysely<DB>) {
  return {
    async add(t: TrashRecord): Promise<void> {
      await db
        .insertInto("trash")
        .values({
          id: t.id,
          profile_id: t.profileId,
          profile_name: t.profileName,
          group_name: t.groupName,
          settings: writeJson(t.settings),
          path: t.path,
          deleted_at: t.deletedAt,
          purge_after: t.purgeAfter,
        })
        .execute();
    },
    async list(): Promise<TrashRecord[]> {
      return (await db.selectFrom("trash").selectAll().orderBy("deleted_at", "desc").execute()).map(toRecord);
    },
    async get(id: string): Promise<TrashRecord | undefined> {
      const row = await db.selectFrom("trash").selectAll().where("id", "=", id).executeTakeFirst();
      return row && toRecord(row);
    },
    async due(now: string): Promise<TrashRecord[]> {
      return (await db.selectFrom("trash").selectAll().where("purge_after", "<", now).execute()).map(toRecord);
    },
    async delete(id: string): Promise<void> {
      await db.deleteFrom("trash").where("id", "=", id).execute();
    },
  };
}
