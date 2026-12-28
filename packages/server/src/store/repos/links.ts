import type { Kysely, Selectable } from "kysely";
import type { DB } from "../tables.ts";

/** The session a used link gave. `userId` null: without a sign-in. */
export type LinkSessionRecord = {
  hash: string;
  until: string;
  userId: string | null;
  /** What of the user it was given to; another password or role no longer matches. */
  userStamp: string | null;
  /** The signed-in browser that pressed the button, if one did: signing it out ends this too. */
  tokenId: string | null;
};

export type LinkRecord = {
  id: string;
  runId: string;
  secretHash: string;
  createdAt: string;
  expiresAt: string;
  createdBy: string;
  creatorId: string | null;
  usedAt: string | null;
  revokedAt: string | null;
  session: LinkSessionRecord | null;
};

export type NewLink = Pick<LinkRecord, "id" | "runId" | "secretHash" | "createdAt" | "expiresAt" | "createdBy" | "creatorId">;

const toRecord = (r: Selectable<DB["links"]>): LinkRecord => ({
  id: r.id,
  runId: r.run_id,
  secretHash: r.secret_hash,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
  createdBy: r.created_by,
  creatorId: r.creator_id,
  usedAt: r.used_at,
  revokedAt: r.revoked_at,
  session:
    r.session_hash === null || r.session_until === null
      ? null
      : {
          hash: r.session_hash,
          until: r.session_until,
          userId: r.session_user_id,
          userStamp: r.session_user_stamp,
          tokenId: r.session_token_id,
        },
});

export function linksRepo(db: Kysely<DB>) {
  const rows = () => db.selectFrom("links").selectAll();
  return {
    async create(link: NewLink): Promise<void> {
      await db
        .insertInto("links")
        .values({
          id: link.id,
          run_id: link.runId,
          secret_hash: link.secretHash,
          created_at: link.createdAt,
          expires_at: link.expiresAt,
          created_by: link.createdBy,
          creator_id: link.creatorId,
          used_at: null,
          revoked_at: null,
          session_hash: null,
          session_until: null,
          session_user_id: null,
          session_user_stamp: null,
          session_token_id: null,
        })
        .execute();
    },
    async byId(id: string): Promise<LinkRecord | undefined> {
      const row = await rows().where("id", "=", id).executeTakeFirst();
      return row && toRecord(row);
    },
    async bySecretHash(hash: string): Promise<LinkRecord | undefined> {
      const row = await rows().where("secret_hash", "=", hash).executeTakeFirst();
      return row && toRecord(row);
    },
    async bySessionHash(hash: string): Promise<LinkRecord | undefined> {
      const row = await rows().where("session_hash", "=", hash).executeTakeFirst();
      return row && toRecord(row);
    },
    /** Those that could still matter: not revoked, and either unused and in time or with a session. */
    async live(now: string): Promise<LinkRecord[]> {
      const found = await rows()
        .where("revoked_at", "is", null)
        .where((w) => w.or([w.and([w("used_at", "is", null), w("expires_at", ">", now)]), w("session_hash", "is not", null)]))
        .orderBy("created_at")
        .execute();
      return found.map(toRecord);
    },
    /** Uses a link up and stores its session. False if it was used, revoked or over by now: only one caller gets true. */
    async use(id: string, at: string, session: LinkSessionRecord): Promise<boolean> {
      const result = await db
        .updateTable("links")
        .set({
          used_at: at,
          session_hash: session.hash,
          session_until: session.until,
          session_user_id: session.userId,
          session_user_stamp: session.userStamp,
          session_token_id: session.tokenId,
        })
        .where("id", "=", id)
        .where("used_at", "is", null)
        .where("revoked_at", "is", null)
        .where("expires_at", ">", at)
        .executeTakeFirst();
      return Number(result.numUpdatedRows) > 0;
    },
    /** False if there was no session to end. */
    async endSession(id: string): Promise<boolean> {
      const result = await db
        .updateTable("links")
        .set({ session_hash: null })
        .where("id", "=", id)
        .where("session_hash", "is not", null)
        .executeTakeFirst();
      return Number(result.numUpdatedRows) > 0;
    },
    async revoke(id: string, at: string): Promise<void> {
      await db.updateTable("links").set({ revoked_at: at, session_hash: null }).where("id", "=", id).execute();
    },
  };
}
