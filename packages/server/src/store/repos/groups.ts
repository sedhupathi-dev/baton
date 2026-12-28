import { ScopedOverrides } from "@baton/shared";
import type { Kysely } from "kysely";
import type { DB } from "../tables.ts";
import { readJson, writeJson } from "./json.ts";

export type GroupRecord = { id: string; name: string; createdAt: string; settings: ScopedOverrides; profiles: number };

export function groupsRepo(db: Kysely<DB>) {
  const base = () =>
    db
      .selectFrom("groups")
      .leftJoin("profiles", "profiles.group_id", "groups.id")
      .select([
        "groups.id",
        "groups.name",
        "groups.created_at",
        "groups.settings",
        (eb) => eb.fn.count<number>("profiles.id").as("profiles"),
      ])
      .groupBy("groups.id");
  const toRecord = (r: { id: string; name: string; created_at: string; settings: string; profiles: number }): GroupRecord => ({
    id: r.id,
    name: r.name,
    createdAt: r.created_at,
    settings: readJson(ScopedOverrides, r.settings, `settings of group ${r.name}`),
    profiles: Number(r.profiles),
  });
  return {
    async list(): Promise<GroupRecord[]> {
      return (await base().orderBy("groups.name").execute()).map(toRecord);
    },
    async byName(name: string): Promise<GroupRecord | undefined> {
      const row = await base().where("groups.name", "=", name).executeTakeFirst();
      return row && toRecord(row);
    },
    async byId(id: string): Promise<GroupRecord | undefined> {
      const row = await base().where("groups.id", "=", id).executeTakeFirst();
      return row && toRecord(row);
    },
    async create(g: { id: string; name: string; createdAt: string; settings: ScopedOverrides }): Promise<void> {
      await db
        .insertInto("groups")
        .values({ id: g.id, name: g.name, created_at: g.createdAt, settings: writeJson(g.settings) })
        .execute();
    },
    async setSettings(id: string, settings: ScopedOverrides): Promise<void> {
      await db
        .updateTable("groups")
        .set({ settings: writeJson(settings) })
        .where("id", "=", id)
        .execute();
    },
    async delete(id: string): Promise<void> {
      await db.deleteFrom("groups").where("id", "=", id).execute();
    },
  };
}
