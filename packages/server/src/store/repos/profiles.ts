import { ScopedOverrides } from "@baton/shared";
import type { Kysely } from "kysely";
import type { DB } from "../tables.ts";
import { readJson, writeJson } from "./json.ts";

export type ProfileRecord = { id: string; name: string; groupId: string; groupName: string; createdAt: string; settings: ScopedOverrides };

export function profilesRepo(db: Kysely<DB>) {
  const base = () =>
    db
      .selectFrom("profiles")
      .innerJoin("groups", "groups.id", "profiles.group_id")
      .select([
        "profiles.id",
        "profiles.name",
        "profiles.group_id",
        "groups.name as group_name",
        "profiles.created_at",
        "profiles.settings",
      ]);
  const toRecord = (r: {
    id: string;
    name: string;
    group_id: string;
    group_name: string;
    created_at: string;
    settings: string;
  }): ProfileRecord => ({
    id: r.id,
    name: r.name,
    groupId: r.group_id,
    groupName: r.group_name,
    createdAt: r.created_at,
    settings: readJson(ScopedOverrides, r.settings, `settings of profile ${r.name}`),
  });
  return {
    async list(groupId?: string): Promise<ProfileRecord[]> {
      let q = base().orderBy("profiles.name");
      if (groupId) q = q.where("profiles.group_id", "=", groupId);
      return (await q.execute()).map(toRecord);
    },
    async byName(name: string): Promise<ProfileRecord | undefined> {
      const row = await base().where("profiles.name", "=", name).executeTakeFirst();
      return row && toRecord(row);
    },
    async byId(id: string): Promise<ProfileRecord | undefined> {
      const row = await base().where("profiles.id", "=", id).executeTakeFirst();
      return row && toRecord(row);
    },
    async create(p: { id: string; name: string; groupId: string; createdAt: string; settings: ScopedOverrides }): Promise<void> {
      await db
        .insertInto("profiles")
        .values({ id: p.id, name: p.name, group_id: p.groupId, created_at: p.createdAt, settings: writeJson(p.settings) })
        .execute();
    },
    async update(id: string, change: { groupId?: string; settings?: ScopedOverrides }): Promise<void> {
      await db
        .updateTable("profiles")
        .set({
          ...(change.groupId !== undefined ? { group_id: change.groupId } : {}),
          ...(change.settings !== undefined ? { settings: writeJson(change.settings) } : {}),
        })
        .where("id", "=", id)
        .execute();
    },
    async delete(id: string): Promise<void> {
      await db.deleteFrom("profiles").where("id", "=", id).execute();
    },
  };
}
