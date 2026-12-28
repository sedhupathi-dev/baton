/**
 * The audit log's chain: what of an entry is hashed, how the next one is made, and how a log is checked. Pure; the
 * same rules are written out in docs/audit.md, so that somebody else can check an export.
 */
import { createHash } from "node:crypto";

export type AuditFields = {
  at: string;
  user: string | null;
  via: string;
  address: string | null;
  action: string;
  target: string | null;
  /** A JSON object as text, hashed as the text it is (never read and written again). */
  data: string;
};
export type AuditRow = AuditFields & { id: number; prevHash: string; hash: string };
export type ChainHead = Pick<AuditRow, "id" | "hash">;

/** `prevHash` of the very first entry. */
export const FIRST_PREV_HASH = "0".repeat(64);
/** Names the rules below. A change to them needs a new one. */
const FORMAT = "baton.audit.1";
export const MAX_DATA_BYTES = 4096;
/** The action of the entry that stands for the old ones retention removed. */
export const CUT_ACTION = "audit.cut";

/**
 * The bytes that are hashed: the UTF-8 of one JSON array with the fields in a fixed order. JSON keeps them apart
 * whatever they hold: text is quoted and escaped, a missing value is `null` and not `""`, and `id` is a number.
 */
export function entryBytes(e: Omit<AuditRow, "hash">): Buffer {
  return Buffer.from(JSON.stringify([FORMAT, e.id, e.at, e.user, e.via, e.address, e.action, e.target, e.data, e.prevHash]), "utf8");
}

export const entryHash = (e: Omit<AuditRow, "hash">): string => createHash("sha256").update(entryBytes(e)).digest("hex");

/** Text as the database gives it back: half a surrogate pair and NUL don't survive it, so neither is ever hashed. */
const storable = (s: string) => s.toWellFormed().replaceAll("\u0000", "\ufffd");
const orNull = (s: string | null) => (s === null ? null : storable(s));

/** The entry after `head` (null: the first of all). */
export function nextEntry(head: ChainHead | null, fields: AuditFields): AuditRow {
  const entry = {
    id: (head?.id ?? 0) + 1,
    at: storable(fields.at),
    user: orNull(fields.user),
    via: storable(fields.via),
    address: orNull(fields.address),
    action: storable(fields.action),
    target: orNull(fields.target),
    data: storable(fields.data),
    prevHash: head?.hash ?? FIRST_PREV_HASH,
  };
  return { ...entry, hash: entryHash(entry) };
}

/** `data` as JSON of at most `MAX_DATA_BYTES`: long texts are shortened, and if that isn't enough, only the names stay. */
export function fitData(data: Record<string, unknown>): string {
  const fits = (text: string) => Buffer.byteLength(text, "utf8") <= MAX_DATA_BYTES;
  let text = JSON.stringify(data);
  for (const max of [200, 60, 20]) {
    if (fits(text)) return text;
    text = JSON.stringify(data, (_key, v) => (typeof v === "string" && v.length > max ? `${v.slice(0, max)}…` : v));
  }
  if (fits(text)) return text;
  return JSON.stringify({
    cut: true,
    keys: Object.keys(data)
      .slice(0, 20)
      .map((k) => k.slice(0, 40)),
  });
}

export type BrokenPlace = { id: number; reason: string };
export type ChainResult = {
  ok: boolean;
  /** Entries read, up to and including a broken one. */
  entries: number;
  firstId: number | null;
  lastId: number | null;
  /** The newest entry's hash, to keep somewhere else; null when the log is empty or broken. */
  lastHash: string | null;
  /** The first place that doesn't fit. */
  broken: BrokenPlace | null;
  /** Entries up to this id were removed by retention, and an entry in the log says so. */
  cutThrough: number | null;
};

/** What a cut entry says it removed. */
function cutOf(row: AuditRow): { through: number; hash: string } | null {
  if (row.action !== CUT_ACTION) return null;
  try {
    const { through, hash } = JSON.parse(row.data) as { through?: unknown; hash?: unknown };
    return typeof through === "number" && typeof hash === "string" ? { through, hash } : null;
  } catch {
    return null;
  }
}

/**
 * Walks a log: give it every row, oldest first, then ask for the result. After the first fault it only goes on
 * looking for the entry that explains a log not starting at 1, so that the fault isn't reported as a missing start.
 */
export function chainChecker() {
  let first: AuditRow | null = null;
  let last: AuditRow | null = null;
  let entries = 0;
  let broken: BrokenPlace | null = null;
  let vouched = false;

  function fault(row: AuditRow): string | null {
    if (last && row.id !== last.id + 1) return `entries ${last.id + 1} to ${row.id - 1} are missing`;
    if (entryHash(row) !== row.hash) return "the entry was changed: its hash doesn't fit its contents";
    if (last && row.prevHash !== last.hash) return "it doesn't follow the entry before it: one of them was changed, removed or moved";
    if (!last && row.id === 1 && row.prevHash !== FIRST_PREV_HASH) return "the first entry claims to follow another one";
    return null;
  }

  return {
    add(row: AuditRow): void {
      const explains = () => {
        const cut = first && cutOf(row);
        return !!cut && cut.through === (first as AuditRow).id - 1 && cut.hash === (first as AuditRow).prevHash;
      };
      /** For the first faulty entry and those after it: a changed one vouches for nothing. */
      const lookForCut = () => {
        if (explains() && entryHash(row) === row.hash) vouched = true;
      };
      if (broken) {
        lookForCut();
        return;
      }
      entries++;
      const reason = fault(row);
      if (reason) {
        broken = { id: row.id, reason };
        lookForCut();
        return;
      }
      first ??= row;
      last = row;
      if (explains()) vouched = true;
    },
    result(): ChainResult {
      // Retention leaves an entry that says what it removed; without one, the oldest were taken away by hand.
      const unexplained: BrokenPlace | null =
        first && first.id !== 1 && !vouched
          ? { id: first.id, reason: `entries before ${first.id} are missing, and nothing in the log says they were cut off` }
          : null;
      const found = unexplained ?? broken;
      return {
        ok: found === null,
        entries,
        firstId: first?.id ?? null,
        lastId: last?.id ?? null,
        lastHash: found ? null : (last?.hash ?? null),
        broken: found,
        cutThrough: first && first.id > 1 && vouched ? first.id - 1 : null,
      };
    },
  };
}
