import type { TokenScope } from "@baton/shared";
import type { Kysely } from "kysely";
import type { DB } from "../tables.ts";

/** `session`: a signed-in browser. `api`: a token for the CLI, scripts and agents. */
export type TokenKind = "session" | "api";

export type TokenRecord = {
  id: string;
  name: string;
  hash: string;
  scope: TokenScope;
  createdAt: string;
  lastUsedAt: string | null;
  /** Null: made on the baton machine by its owner, without signing in. */
  userId: string | null;
  kind: TokenKind;
  /** Set for sessions older than session expiry: what their age counts from instead of `createdAt`. */
  sessionSince: string | null;
};

/** Which tokens someone may see: everything, one user's, or one user's sessions. */
export type TokenFilter = { userId?: string | undefined; kind?: TokenKind | undefined };

const parseScope = (scope: string): TokenScope => (scope === "agent" ? "agent" : "full");

export function tokensRepo(db: Kysely<DB>) {
  const rows = () =>
    db.selectFrom("tokens").select(["id", "name", "hash", "scope", "created_at", "last_used_at", "user_id", "kind", "session_since"]);
  type Row = Awaited<ReturnType<ReturnType<typeof rows>["execute"]>>[number];
  const toRecord = (r: Row): TokenRecord => ({
    id: r.id,
    name: r.name,
    hash: r.hash,
    scope: parseScope(r.scope),
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
    userId: r.user_id,
    kind: r.kind === "session" ? "session" : "api",
    sessionSince: r.session_since,
  });
  return {
    async create(t: Omit<TokenRecord, "lastUsedAt" | "sessionSince">): Promise<void> {
      await db
        .insertInto("tokens")
        .values({
          id: t.id,
          name: t.name,
          hash: t.hash,
          scope: t.scope,
          created_at: t.createdAt,
          last_used_at: null,
          user_id: t.userId,
          kind: t.kind,
          session_since: null,
        })
        .execute();
    },
    async list(filter: TokenFilter = {}): Promise<TokenRecord[]> {
      let query = rows().orderBy("created_at");
      if (filter.userId !== undefined) query = query.where("user_id", "=", filter.userId);
      if (filter.kind !== undefined) query = query.where("kind", "=", filter.kind);
      return (await query.execute()).map(toRecord);
    },
    async byHash(hash: string): Promise<TokenRecord | undefined> {
      const row = await rows().where("hash", "=", hash).executeTakeFirst();
      return row && toRecord(row);
    },
    async touch(id: string, at: string): Promise<void> {
      await db.updateTable("tokens").set({ last_used_at: at }).where("id", "=", id).execute();
    },
    /** False when there is no such token within what the filter allows. */
    async delete(id: string, filter: TokenFilter = {}): Promise<boolean> {
      let query = db.deleteFrom("tokens").where("id", "=", id);
      if (filter.userId !== undefined) query = query.where("user_id", "=", filter.userId);
      if (filter.kind !== undefined) query = query.where("kind", "=", filter.kind);
      return Number((await query.executeTakeFirst()).numDeletedRows) > 0;
    },
    /** Signs a user's browsers out, except the one given. */
    async deleteSessions(userId: string, keep?: string): Promise<void> {
      let query = db.deleteFrom("tokens").where("user_id", "=", userId).where("kind", "=", "session");
      if (keep !== undefined) query = query.where("id", "!=", keep);
      await query.execute();
    },
  };
}
