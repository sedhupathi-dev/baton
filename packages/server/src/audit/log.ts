/**
 * The one place that writes the audit log. A change and its entries are one transaction: without the entry, there is
 * no change.
 */
import type { Kysely } from "kysely";
import type { Clock } from "../clock.ts";
import { keyedLock } from "../lock.ts";
import { type Masker, secretMasker } from "../secrets/mask.ts";
import type { AuditFilter } from "../store/repos/audit.ts";
import { createRepos, type Repos } from "../store/repos/index.ts";
import type { DB } from "../store/tables.ts";
import { type Actor, currentActor, SYSTEM } from "./actor.ts";
import { type AuditRow, type ChainHead, type ChainResult, CUT_ACTION, chainChecker, fitData, nextEntry } from "./chain.ts";

export type AuditEntry = {
  action: string;
  target?: string | null | undefined;
  /** Never a password, a secret's value, a token, a key, typed or page text, or a run's input or state. */
  data?: Record<string, unknown> | undefined;
  /** Who, where it isn't the current actor (a sign-in: the one being signed in). */
  by?: Partial<Actor> | undefined;
  /** Values only this entry's run knows, masked along with every stored secret; null: they can't be read, so `data` is left out. */
  extra?: readonly string[] | null | undefined;
  /** Shortens `data` once it's masked. Its result is masked again, for forms that only show up then. */
  shorten?: ((data: Record<string, unknown>) => Record<string, unknown>) | undefined;
  /** `data` is made of nothing but the log's own numbers and hashes, which masking must not touch. */
  own?: boolean | undefined;
};

/** One masker for every stored secret's value and `extra` ones: masking in two passes would break up the longer values. */
export type Masking = (extra?: readonly string[]) => Masker;

export type Record_ = (...entries: AuditEntry[]) => Promise<void>;

/** Names and the like are cut to this; `data` has its own limit. */
const MAX_TEXT = 200;
/** Said in place of what couldn't be masked. */
const HIDDEN = "[hidden: stored secrets can't be read]";
/** Rows read at a time when walking the whole log. */
const BATCH = 1000;
const NO_EXTRA: readonly string[] = [];
const REMOVED_WHILE_READING = "older entries were removed while this export was being made; start it again";

const short = (s: string | null) => (s === null || s.length <= MAX_TEXT ? s : `${s.slice(0, MAX_TEXT)}…`);
/** Lets requests and timers in between two batches of a long walk. */
const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));

export function auditLog({
  db,
  clock,
  mask,
  onError = () => {},
}: {
  db: Kysely<DB>;
  clock: Clock;
  /** Makes maskers that know every stored secret (`secrets.maskerForAudit`). */
  mask: () => Promise<Masking>;
  onError?: (context: string, error: unknown) => void;
}) {
  /** Cutting and checking take turns: a check mustn't see the log while its oldest entries go. */
  const cutting = keyedLock();
  /** The last of the writes by `attempt`: they go one after the other, and closing the store waits for them. */
  let attempts: Promise<unknown> = Promise.resolve();

  /** Null when the stored values can't be read: then entries keep who and what, and leave out the rest. */
  async function masker(): Promise<Masking | null> {
    try {
      return await mask();
    } catch (e) {
      onError("masking an audit entry", e);
      return null;
    }
  }

  const maskerFor = (all: Masking | null, extra: readonly string[]): Masker => (all ? all(extra) : secretMasker(extra));
  /**
   * A masker that has been used once. Its pattern is only compiled at first use, for plain text and for other text
   * apart, which takes long with many secrets.
   */
  const readyMasker = (all: Masking | null, extra: readonly string[]): Masker => {
    const masker = maskerFor(all, extra);
    masker(["warm up", "warm up \u2026"]);
    return masker;
  };

  /**
   * `made`: maskers built already, by their extra values; only for this change, so no value is kept longer. `after`:
   * the entry to follow, where the newest one is no longer in the table (a cut that removed them all).
   */
  async function append(
    repos: Repos,
    all: Masking | null,
    entries: readonly AuditEntry[],
    { made = new Map(), after }: { made?: Map<readonly string[], Masker>; after?: ChainHead } = {},
  ): Promise<void> {
    if (entries.length === 0) return;
    let head = after ?? (await repos.audit.head()) ?? null;
    for (const entry of entries) {
      const actor = { ...currentActor(), ...entry.by };
      const extra = entry.extra ?? NO_EXTRA;
      // Entries of one change often share their extra values: a masker is built once for them.
      const scrub = made.get(extra) ?? maskerFor(all, extra);
      made.set(extra, scrub);
      const text = (v: string | null): string | null => short(v === null ? null : scrub(v));
      // A user's name is baton's own; anything else could hold anything.
      const unmaskable = all === null;
      const masked = (data: Record<string, unknown>) => (entry.shorten ? scrub(entry.shorten(scrub(data))) : scrub(data));
      const row = nextEntry(head, {
        at: clock.now().toISOString(),
        user: text(actor.user),
        via: unmaskable && actor.via.startsWith("token:") ? "token" : (text(actor.via) as string),
        address: text(actor.address),
        action: entry.action,
        target: unmaskable && entry.target != null ? HIDDEN : text(entry.target ?? null),
        data: fitData(
          entry.own
            ? (entry.data ?? {})
            : (unmaskable || entry.extra === null) && entry.data
              ? { hidden: HIDDEN }
              : masked(entry.data ?? {}),
        ),
      });
      await repos.audit.append(row);
      head = row;
    }
  }

  /**
   * One change and its entries, in one transaction. In `fn`, use only the repositories it's given: anything else
   * that reads the database would wait for this transaction to end, and never get there.
   *
   * `ahead`: the entries `fn` will record, or those with `extra` values: their maskers are built before the
   * transaction, which holds up every other write meanwhile.
   */
  async function change<T>(fn: (repos: Repos, record: Record_) => Promise<T>, ahead: readonly AuditEntry[] = []): Promise<T> {
    // Before the transaction: reading the secrets needs the database too.
    const all = await masker();
    // Also the one for entries without extra values.
    const made = new Map([[NO_EXTRA, readyMasker(all, NO_EXTRA)]]);
    for (const { extra } of ahead) if (extra && !made.has(extra)) made.set(extra, readyMasker(all, extra));
    return db.transaction().execute(async (trx) => {
      const repos = createRepos(trx);
      // The write lock from the start: what `fn` and the entry read stays true until both are written.
      await repos.audit.lock();
      return fn(repos, (...entries) => append(repos, all, entries, { made }));
    });
  }

  const record = (...entries: AuditEntry[]): Promise<void> => change((_repos, add) => add(...entries), entries);
  const read = createRepos(db).audit;

  return {
    change,
    record,
    /**
     * For what must happen even if it can't be recorded (stopping a run, signing out). Written in the order of the
     * calls, also where nothing waits for it.
     */
    attempt(...entries: AuditEntry[]): Promise<void> {
      const written = attempts.then(() => record(...entries)).catch((e: unknown) => onError("writing the audit log", e));
      attempts = written.catch(() => {});
      return written;
    },

    /** Resolves once every `attempt` made so far is over; to be awaited before the store closes. */
    async settled(): Promise<void> {
      await attempts;
    },

    page: (filter: AuditFilter, page: { before?: number | undefined; limit: number }) => read.page(filter, page),

    /**
     * Every entry that matches, oldest first, in batches; entries added meanwhile aren't included. Throws rather
     * than go on where retention removed entries that weren't read yet: what was given out would have a gap. It
     * doesn't hold retention up, since a slow reader could do that for as long as it liked.
     */
    async *walk(filter: AuditFilter = {}): AsyncGenerator<AuditRow[]> {
      let through: number | undefined;
      let after = 0;
      for (;;) {
        // One transaction, so that no cut fits between seeing what's left and reading it.
        const rows = await db.transaction().execute(async (trx) => {
          const repo = createRepos(trx).audit;
          const oldest = (await repo.oldestId()) ?? 1;
          if (through === undefined) {
            through = (await repo.head())?.id ?? 0;
            after = oldest - 1;
          } else if (oldest > after + 1) throw new Error(REMOVED_WHILE_READING);
          return repo.after(filter, after, BATCH, through);
        });
        if (rows.length > 0) yield rows;
        after = rows.at(-1)?.id ?? after;
        // A short batch had all that was left, so nothing removed from here on is missing from it.
        if (rows.length < BATCH || after >= (through as number)) return;
        await breathe();
      }
    },

    /** Walks the whole chain and says the first place where it doesn't fit. */
    check(): Promise<ChainResult> {
      return cutting("", async () => {
        const checker = chainChecker();
        let after = Number.MIN_SAFE_INTEGER;
        for (;;) {
          const rows = await read.after({}, after, BATCH);
          if (rows.length === 0) return checker.result();
          for (const row of rows) checker.add(row);
          after = (rows.at(-1) as AuditRow).id;
          await breathe();
        }
      });
    },

    /** Removes entries older than `days`, leaving one that says what went, so the chain can still be checked. */
    cut(days: number): Promise<number> {
      const before = new Date(clock.now().getTime() - days * 24 * 60 * 60 * 1000).toISOString();
      return cutting("", () =>
        db.transaction().execute(async (trx) => {
          const repos = createRepos(trx);
          await repos.audit.lock();
          // Read before anything goes: with everything old, the next entry still follows the last one removed.
          const head = await repos.audit.head();
          const removed = await repos.audit.cut(before);
          if (!head || !removed) return 0;
          const entry = { action: CUT_ACTION, by: SYSTEM, own: true, data: { ...removed, before } };
          await append(repos, null, [entry], { after: head });
          return removed.count;
        }),
      );
    },
  };
}
export type AuditLog = ReturnType<typeof auditLog>;
