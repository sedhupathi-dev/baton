import type { Kysely } from "kysely";
import type { AuditRow, ChainHead } from "../../audit/chain.ts";
import type { DB } from "../tables.ts";

export type AuditFilter = {
  /** Entries at or after this time, and before `to`. */
  from?: string | undefined;
  to?: string | undefined;
  user?: string | undefined;
  action?: string | undefined;
  target?: string | undefined;
};

/** The audit table. Entries are added and read; there is no update, and nothing is removed but by retention (`cut`). */
export function auditRepo(db: Kysely<DB>) {
  const rows = () => db.selectFrom("audit").selectAll();
  type Row = Awaited<ReturnType<ReturnType<typeof rows>["execute"]>>[number];
  const toEntry = ({ prev_hash, ...r }: Row): AuditRow => ({ ...r, prevHash: prev_hash });

  function filtered(f: AuditFilter) {
    let q = rows();
    if (f.from !== undefined) q = q.where("at", ">=", f.from);
    if (f.to !== undefined) q = q.where("at", "<", f.to);
    if (f.user !== undefined) q = q.where("user", "=", f.user);
    if (f.action !== undefined) q = q.where("action", "=", f.action);
    if (f.target !== undefined) q = q.where("target", "=", f.target);
    return q;
  }

  return {
    /**
     * Takes the database's write lock for the rest of the transaction, so that what is read next (the head) is still
     * the head when an entry is added, whatever other processes do.
     */
    async lock(): Promise<void> {
      await db.deleteFrom("audit").where("id", "<", 0).execute();
    },
    async head(): Promise<ChainHead | undefined> {
      return db.selectFrom("audit").select(["id", "hash"]).orderBy("id", "desc").limit(1).executeTakeFirst();
    },
    async oldestId(): Promise<number | undefined> {
      return (await db.selectFrom("audit").select("id").orderBy("id").limit(1).executeTakeFirst())?.id;
    },
    async append({ prevHash, ...e }: AuditRow): Promise<void> {
      await db
        .insertInto("audit")
        .values({ ...e, prev_hash: prevHash })
        .execute();
    },
    /** Newest first; `before`: only entries with a lower id. */
    async page(f: AuditFilter, { before, limit }: { before?: number | undefined; limit: number }): Promise<AuditRow[]> {
      let q = filtered(f);
      if (before !== undefined) q = q.where("id", "<", before);
      return (await q.orderBy("id", "desc").limit(limit).execute()).map(toEntry);
    },
    /** Oldest first: the entries after `after` and up to `through`, at most `limit`. */
    async after(f: AuditFilter, after: number, limit: number, through?: number): Promise<AuditRow[]> {
      let q = filtered(f).where("id", ">", after);
      if (through !== undefined) q = q.where("id", "<=", through);
      return (await q.orderBy("id").limit(limit).execute()).map(toEntry);
    },
    /**
     * Retention: removes the oldest entries, up to the first one that isn't older than `before` (so what stays has
     * no holes), and says what was removed; null when there's nothing that old.
     */
    async cut(before: string): Promise<{ through: number; hash: string; count: number } | null> {
      const kept = await db.selectFrom("audit").select("id").where("at", ">=", before).orderBy("id").limit(1).executeTakeFirst();
      let q = db.selectFrom("audit").select(["id", "hash"]).orderBy("id", "desc").limit(1);
      if (kept) q = q.where("id", "<", kept.id);
      const last = await q.executeTakeFirst();
      if (!last) return null;
      const removed = await db.deleteFrom("audit").where("id", "<=", last.id).executeTakeFirst();
      return { through: last.id, hash: last.hash, count: Number(removed.numDeletedRows) };
    },
  };
}
