import type { Event } from "@baton/shared";
import type { Kysely } from "kysely";
import { z } from "zod";
import type { DB } from "../tables.ts";
import { readJson, writeJson } from "./json.ts";

const Data = z.record(z.string(), z.unknown());

export function eventsRepo(db: Kysely<DB>) {
  return {
    async add(e: Omit<Event, "id">): Promise<Event> {
      const row = await db
        .insertInto("events")
        .values({ at: e.at, type: e.type, subject: e.subject, data: writeJson(e.data) })
        .returning("id")
        .executeTakeFirstOrThrow();
      return { id: row.id, ...e };
    },
    /** Events after `after`, oldest first; without `after`, the latest `limit` (still oldest first). */
    async list({ after, limit = 100 }: { after?: number; limit?: number } = {}): Promise<Event[]> {
      const rows =
        after === undefined
          ? (await db.selectFrom("events").selectAll().orderBy("id", "desc").limit(limit).execute()).reverse()
          : await db.selectFrom("events").selectAll().where("id", ">", after).orderBy("id").limit(limit).execute();
      return rows.map((r) => ({ id: r.id, at: r.at, type: r.type, subject: r.subject, data: readJson(Data, r.data, "event data") }));
    },
    async purgeBefore(at: string): Promise<number> {
      const r = await db.deleteFrom("events").where("at", "<", at).executeTakeFirst();
      return Number(r.numDeletedRows);
    },
  };
}
