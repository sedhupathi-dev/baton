import { HookSpec } from "@baton/shared";
import type { Kysely } from "kysely";
import type { DB } from "../tables.ts";
import { readJson, writeJson } from "./json.ts";

export type HookRecord = { id: string; spec: HookSpec; createdAt: string };

/** Global hooks, set in settings. */
export function hooksRepo(db: Kysely<DB>) {
  return {
    async list(): Promise<HookRecord[]> {
      const rows = await db.selectFrom("hooks").selectAll().orderBy("created_at").execute();
      return rows.map((r) => ({ id: r.id, spec: readJson(HookSpec, r.spec, "hook"), createdAt: r.created_at }));
    },
    async add(h: HookRecord): Promise<void> {
      await db
        .insertInto("hooks")
        .values({ id: h.id, spec: writeJson(h.spec), created_at: h.createdAt })
        .execute();
    },
    async delete(id: string): Promise<boolean> {
      const r = await db.deleteFrom("hooks").where("id", "=", id).executeTakeFirst();
      return Number(r.numDeletedRows) > 0;
    },
  };
}
