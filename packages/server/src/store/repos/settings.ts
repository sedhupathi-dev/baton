import { GlobalOverrides } from "@baton/shared";
import type { Kysely } from "kysely";
import type { DB } from "../tables.ts";
import { readJson, writeJson } from "./json.ts";

export function settingsRepo(db: Kysely<DB>) {
  return {
    async getGlobal(): Promise<GlobalOverrides> {
      const row = await db.selectFrom("global_settings").select("settings").where("id", "=", 1).executeTakeFirst();
      return row ? readJson(GlobalOverrides, row.settings, "global settings") : {};
    },
    async setGlobal(settings: GlobalOverrides): Promise<void> {
      const text = writeJson(GlobalOverrides.parse(settings));
      await db
        .insertInto("global_settings")
        .values({ id: 1, settings: text })
        .onConflict((oc) => oc.column("id").doUpdateSet({ settings: text }))
        .execute();
    },
  };
}
