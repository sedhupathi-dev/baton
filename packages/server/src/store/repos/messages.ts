import { ChannelEvent } from "@baton/shared";
import type { Kysely, Selectable } from "kysely";
import type { DB } from "../tables.ts";

export type MessageState = "pending" | "sent" | "failed";

/** One message to one channel: waiting to be sent, or kept a while so the same isn't sent again. */
export type MessageRecord = {
  id: string;
  channelId: string;
  runId: string;
  event: ChannelEvent;
  /** A hash of the reason: two different ones are two messages. */
  reasonKey: string;
  automation: string;
  profile: string;
  /** Masked and shortened. */
  reason: string | null;
  createdAt: string;
  state: MessageState;
  attempts: number;
  nextAt: string;
  /** The takeover link made for it: its id, never its address. */
  linkId: string | null;
};

const toRecord = (r: Selectable<DB["messages"]>): MessageRecord => ({
  id: r.id,
  channelId: r.channel_id,
  runId: r.run_id,
  event: ChannelEvent.parse(r.event),
  reasonKey: r.reason_key,
  automation: r.automation,
  profile: r.profile,
  reason: r.reason,
  createdAt: r.created_at,
  state: r.state === "sent" ? "sent" : r.state === "failed" ? "failed" : "pending",
  attempts: r.attempts,
  nextAt: r.next_at,
  linkId: r.link_id,
});

export function messagesRepo(db: Kysely<DB>) {
  return {
    async add(m: MessageRecord): Promise<void> {
      await db
        .insertInto("messages")
        .values({
          id: m.id,
          channel_id: m.channelId,
          run_id: m.runId,
          event: m.event,
          reason_key: m.reasonKey,
          automation: m.automation,
          profile: m.profile,
          reason: m.reason,
          created_at: m.createdAt,
          state: m.state,
          attempts: m.attempts,
          next_at: m.nextAt,
          link_id: m.linkId,
        })
        .execute();
    },
    async byId(id: string): Promise<MessageRecord | undefined> {
      const row = await db.selectFrom("messages").selectAll().where("id", "=", id).executeTakeFirst();
      return row && toRecord(row);
    },
    /** Whether the same was queued for this channel since `since`. */
    async recent(m: Pick<MessageRecord, "channelId" | "runId" | "event" | "reasonKey">, since: string): Promise<boolean> {
      const row = await db
        .selectFrom("messages")
        .select("id")
        .where("run_id", "=", m.runId)
        .where("channel_id", "=", m.channelId)
        .where("event", "=", m.event)
        .where("reason_key", "=", m.reasonKey)
        .where("created_at", ">", since)
        .limit(1)
        .executeTakeFirst();
      return row !== undefined;
    },
    /** Waiting messages, the one due first first. */
    async pending(): Promise<MessageRecord[]> {
      const rows = await db
        .selectFrom("messages")
        .selectAll()
        .where("state", "=", "pending")
        .orderBy("next_at")
        .orderBy("created_at")
        .execute();
      return rows.map(toRecord);
    },
    async update(id: string, change: Partial<Pick<MessageRecord, "state" | "attempts" | "nextAt" | "linkId">>): Promise<void> {
      await db
        .updateTable("messages")
        .set({
          ...(change.state !== undefined ? { state: change.state } : {}),
          ...(change.attempts !== undefined ? { attempts: change.attempts } : {}),
          ...(change.nextAt !== undefined ? { next_at: change.nextAt } : {}),
          ...(change.linkId !== undefined ? { link_id: change.linkId } : {}),
        })
        .where("id", "=", id)
        .execute();
    },
    /** What still waits for a channel is not sent any more. */
    async drop(channelId: string): Promise<void> {
      await db.deleteFrom("messages").where("channel_id", "=", channelId).where("state", "=", "pending").execute();
    },
    /** Removes finished ones older than `before`. */
    async purge(before: string): Promise<void> {
      await db.deleteFrom("messages").where("state", "<>", "pending").where("created_at", "<", before).execute();
    },
  };
}
