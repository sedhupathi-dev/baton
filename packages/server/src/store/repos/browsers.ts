import { type BrowserState, Holder } from "@baton/shared";
import type { Kysely, Selectable } from "kysely";
import { z } from "zod";
import type { DB } from "../tables.ts";
import { readJson, writeJson } from "./json.ts";

/** What the database knows about one open (or opening) browser. */
export type BrowserRecord = {
  profileId: string;
  state: BrowserState;
  pid: number | null;
  port: number | null;
  display: number | null;
  openedAt: string;
  overLimit: boolean;
  holders: Holder[];
  idleSince: string | null;
  /** The watchdog closes the browser after this time if the server stops renewing it. */
  leaseUntil: string;
  missedPings: number;
};

const Holders = z.array(Holder);
const State = z.enum(["starting", "open", "closing"]);

const toRecord = (r: Selectable<DB["browsers"]>): BrowserRecord => ({
  profileId: r.profile_id,
  state: State.parse(r.state),
  pid: r.pid,
  port: r.port,
  display: r.display,
  openedAt: r.opened_at,
  overLimit: r.over_limit === 1,
  holders: readJson(Holders, r.holders, "browser holders"),
  idleSince: r.idle_since,
  leaseUntil: r.lease_until,
  missedPings: r.missed_pings,
});

const toRow = (b: BrowserRecord): Selectable<DB["browsers"]> => ({
  profile_id: b.profileId,
  state: b.state,
  pid: b.pid,
  port: b.port,
  display: b.display,
  opened_at: b.openedAt,
  over_limit: b.overLimit ? 1 : 0,
  holders: writeJson(b.holders),
  idle_since: b.idleSince,
  lease_until: b.leaseUntil,
  missed_pings: b.missedPings,
});

export function browsersRepo(db: Kysely<DB>) {
  return {
    async list(): Promise<BrowserRecord[]> {
      return (await db.selectFrom("browsers").selectAll().orderBy("opened_at").execute()).map(toRecord);
    },
    async get(profileId: string): Promise<BrowserRecord | undefined> {
      const row = await db.selectFrom("browsers").selectAll().where("profile_id", "=", profileId).executeTakeFirst();
      return row && toRecord(row);
    },
    async put(b: BrowserRecord): Promise<void> {
      const row = toRow(b);
      const { profile_id: _key, ...rest } = row;
      await db
        .insertInto("browsers")
        .values(row)
        .onConflict((oc) => oc.column("profile_id").doUpdateSet(rest))
        .execute();
    },
    async delete(profileId: string): Promise<void> {
      await db.deleteFrom("browsers").where("profile_id", "=", profileId).execute();
    },
    /** Pushes every lease forward; the watchdog closes browsers whose lease runs out. */
    async renewLeases(until: string): Promise<void> {
      await db.updateTable("browsers").set({ lease_until: until }).execute();
    },
    /** Browsers whose lease ran out (read by the watchdog). */
    async expired(now: string): Promise<BrowserRecord[]> {
      return (await db.selectFrom("browsers").selectAll().where("lease_until", "<", now).execute()).map(toRecord);
    },
  };
}
