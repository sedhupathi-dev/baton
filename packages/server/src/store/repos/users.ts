import { UserRole } from "@baton/shared";
import type { Kysely } from "kysely";
import type { DB } from "../tables.ts";
import { tokensRepo } from "./tokens.ts";

export type UserRecord = {
  id: string;
  name: string;
  passwordHash: string;
  role: UserRole;
  createdAt: string;
  disabledAt: string | null;
};

function userQueries(db: Kysely<DB>) {
  const rows = () => db.selectFrom("users").selectAll();
  type Row = Awaited<ReturnType<ReturnType<typeof rows>["execute"]>>[number];
  const toRecord = (r: Row): UserRecord => ({
    id: r.id,
    name: r.name,
    passwordHash: r.password_hash,
    role: UserRole.parse(r.role),
    createdAt: r.created_at,
    disabledAt: r.disabled_at,
  });
  return {
    async list(): Promise<UserRecord[]> {
      return (await rows().orderBy("created_at").orderBy("name").execute()).map(toRecord);
    },
    async byId(id: string): Promise<UserRecord | undefined> {
      const row = await rows().where("id", "=", id).executeTakeFirst();
      return row && toRecord(row);
    },
    /** Without regard to upper and lower case (the column's collation). */
    async byName(name: string): Promise<UserRecord | undefined> {
      const row = await rows().where("name", "=", name).executeTakeFirst();
      return row && toRecord(row);
    },
    async insert(u: UserRecord): Promise<void> {
      await db
        .insertInto("users")
        .values({
          id: u.id,
          name: u.name,
          password_hash: u.passwordHash,
          role: u.role,
          created_at: u.createdAt,
          disabled_at: u.disabledAt,
        })
        .execute();
    },
    async update(u: UserRecord): Promise<void> {
      await db
        .updateTable("users")
        .set({ password_hash: u.passwordHash, role: u.role, disabled_at: u.disabledAt })
        .where("id", "=", u.id)
        .execute();
    },
    /** Deletes the user and, with them, their tokens (the foreign key's cascade). */
    async delete(id: string): Promise<void> {
      await db.deleteFrom("users").where("id", "=", id).execute();
    },
  };
}

export type UserTx = { users: ReturnType<typeof userQueries>; tokens: ReturnType<typeof tokensRepo> };

export function usersRepo(db: Kysely<DB>) {
  return {
    ...userQueries(db),
    /** Runs `fn` alone on the database, so what it checks still holds when it writes. */
    transaction<T>(fn: (tx: UserTx) => Promise<T>): Promise<T> {
      return db.transaction().execute((trx) => fn({ users: userQueries(trx), tokens: tokensRepo(trx) }));
    },
  };
}
