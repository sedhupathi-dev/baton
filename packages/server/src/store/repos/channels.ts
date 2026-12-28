import { ChannelEvent, ChannelKind, MailSecurity } from "@baton/shared";
import type { Kysely, Selectable } from "kysely";
import { z } from "zod";
import type { DB } from "../tables.ts";
import { readJson, writeJson } from "./json.ts";

/** Everything about a channel that isn't a secret. Groups and profiles by id, so a new one with an old name isn't taken for it. */
export const ChannelConfig = z.strictObject({
  events: z.array(ChannelEvent),
  groups: z.array(z.string()),
  profiles: z.array(z.string()),
  takeoverLink: z.boolean(),
  webhookHost: z.string().nullable(),
  email: z
    .strictObject({
      host: z.string(),
      port: z.int(),
      security: MailSecurity,
      user: z.string().nullable(),
      from: z.string(),
      to: z.array(z.string()),
      hasPassword: z.boolean(),
    })
    .nullable(),
});
export type ChannelConfig = z.infer<typeof ChannelConfig>;

export type ChannelRecord = {
  id: string;
  name: string;
  kind: ChannelKind;
  config: ChannelConfig;
  paused: { at: string; why: "user" | "failures" } | null;
  failures: number;
  lastSentAt: string | null;
  lastError: string | null;
  /** After a failed try: nothing is sent to it before this. */
  holdUntil: string | null;
  createdAt: string;
};

const toRecord = (r: Selectable<DB["channels"]>): ChannelRecord => ({
  id: r.id,
  name: r.name,
  kind: ChannelKind.parse(r.kind),
  config: readJson(ChannelConfig, r.config, `channel ${r.name}`),
  paused: r.paused_at === null ? null : { at: r.paused_at, why: r.paused_why === "failures" ? "failures" : "user" },
  failures: r.failures,
  lastSentAt: r.last_sent_at,
  lastError: r.last_error,
  holdUntil: r.hold_until,
  createdAt: r.created_at,
});

export function channelsRepo(db: Kysely<DB>) {
  return {
    async list(): Promise<ChannelRecord[]> {
      return (await db.selectFrom("channels").selectAll().orderBy("name").execute()).map(toRecord);
    },
    async byId(id: string): Promise<ChannelRecord | undefined> {
      const row = await db.selectFrom("channels").selectAll().where("id", "=", id).executeTakeFirst();
      return row && toRecord(row);
    },
    async byName(name: string): Promise<ChannelRecord | undefined> {
      const row = await db.selectFrom("channels").selectAll().where("name", "=", name).executeTakeFirst();
      return row && toRecord(row);
    },
    async add(c: ChannelRecord): Promise<void> {
      await db
        .insertInto("channels")
        .values({
          id: c.id,
          name: c.name,
          kind: c.kind,
          config: writeJson(c.config),
          paused_at: c.paused?.at ?? null,
          paused_why: c.paused?.why ?? null,
          failures: c.failures,
          last_sent_at: c.lastSentAt,
          last_error: c.lastError,
          hold_until: c.holdUntil,
          created_at: c.createdAt,
        })
        .execute();
    },
    async setConfig(id: string, config: ChannelConfig): Promise<void> {
      await db
        .updateTable("channels")
        .set({ config: writeJson(config) })
        .where("id", "=", id)
        .execute();
    },
    async pause(id: string, paused: ChannelRecord["paused"]): Promise<void> {
      await db
        .updateTable("channels")
        .set({ paused_at: paused?.at ?? null, paused_why: paused?.why ?? null })
        .where("id", "=", id)
        .execute();
    },
    /** A message arrived: the run of failures is over. */
    async sent(id: string, at: string): Promise<void> {
      await db
        .updateTable("channels")
        .set({ failures: 0, last_sent_at: at, last_error: null, hold_until: null })
        .where("id", "=", id)
        .execute();
    },
    /** A message didn't arrive: holds the channel back, and returns how many in a row. */
    async failed(id: string, error: string, holdUntil: string): Promise<number> {
      const row = await db
        .updateTable("channels")
        .set((eb) => ({ failures: eb("failures", "+", 1), last_error: error, hold_until: holdUntil }))
        .where("id", "=", id)
        .returning("failures")
        .executeTakeFirst();
      return row?.failures ?? 0;
    },
    async resetFailures(id: string): Promise<void> {
      await db.updateTable("channels").set({ failures: 0, last_error: null, hold_until: null }).where("id", "=", id).execute();
    },
    async delete(id: string): Promise<void> {
      await db.deleteFrom("channels").where("id", "=", id).execute();
    },
  };
}
