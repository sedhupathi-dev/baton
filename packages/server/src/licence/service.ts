import { randomBytes } from "node:crypto";
import { open, readFile, rename, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { ApiError, type LicencePayload, type LicencePlan, type LicenceStatus } from "@baton/shared";
import type { AuditLog } from "../audit/log.ts";
import type { Clock } from "../clock.ts";
import type { EventBus } from "../events/bus.ts";
import { type LicencePublicKey, MAX_KEY_BYTES, type ParsedLicence, parseLicenceKey } from "./format.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

export type LicenceDeps = {
  /** BATON_HOME. */
  home: string;
  publicKeys: readonly LicencePublicKey[];
  clock: Clock;
  events: Pick<EventBus, "emit">;
  audit: Pick<AuditLog, "change">;
};

/** What's in the file, checked once; null when there's no licence. */
type Stored = ParsedLicence | null;

function statusOf(stored: Stored, now: number): LicenceStatus {
  if (!stored) return { state: "none", reason: null, licence: null };
  if (!stored.ok) return { state: "invalid", reason: stored.reason, licence: null };
  const { payload } = stored;
  const expires = Date.parse(payload.expiresAt);
  const graceEnds = expires + payload.graceDays * DAY_MS;
  const licence = { ...payload, graceEndsAt: new Date(graceEnds).toISOString() };
  if (Date.parse(payload.issuedAt) > now + DAY_MS) {
    return { state: "invalid", reason: "the licence was issued in the future: check the server's clock", licence };
  }
  return { state: now < expires ? "valid" : now < graceEnds ? "grace" : "expired", reason: null, licence };
}

const eventData = ({ id, holder, issuedAt, expiresAt }: LicencePayload) => ({ id, holder, issuedAt, expiresAt });

/** Never throws: a broken or unreadable file is a licence that's `invalid`, so the server still starts. */
async function load(path: string, publicKeys: readonly LicencePublicKey[]): Promise<Stored> {
  try {
    const st = await stat(path);
    // Checked before reading: a pipe would block, and a huge file would fill the memory.
    if (!st.isFile()) return { ok: false, reason: "licence.key isn't a regular file" };
    if (st.size > 2 * MAX_KEY_BYTES) return { ok: false, reason: "licence.key is too long" };
    return parseLicenceKey(await readFile(path, "utf8"), publicKeys);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    return { ok: false, reason: "licence.key can't be read: check its permissions" };
  }
}

async function writeAtomically(path: string, text: string): Promise<void> {
  const tmp = `${path}.tmp-${randomBytes(8).toString("hex")}`;
  try {
    const handle = await open(tmp, "wx", 0o600);
    try {
      await handle.chmod(0o600);
      await handle.writeFile(text, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, path);
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
}

/**
 * The server's licence: one key in `BATON_HOME/licence.key`, checked offline. Read once and kept in memory; the state
 * is worked out on every call, so it expires without a restart. Nothing else is ever changed or deleted.
 */
export async function licenceService({ home, publicKeys, clock, events, audit }: LicenceDeps) {
  const path = join(home, "licence.key");
  let stored = await load(path, publicKeys);

  // One change at a time, so the file and the memory never disagree.
  let queue: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(change: () => Promise<T>): Promise<T> => {
    const done = queue.then(change);
    queue = done.catch(() => {});
    return done;
  };

  const status = () => statusOf(stored, clock.now().getTime());

  return {
    status,

    /** Whether the features of a plan are on. */
    has(plan: LicencePlan): boolean {
      const { state, licence } = status();
      return (state === "valid" || state === "grace") && licence?.plan === plan;
    },

    /** Most users that may be enabled at once; null without a licence that's on. */
    seats(): number | null {
      const { state, licence } = status();
      return (state === "valid" || state === "grace") && licence ? licence.seats : null;
    },

    /** Stores a key that is valid now; any other is refused and the old one stays. */
    set(key: string): Promise<LicenceStatus> {
      return inTurn(async () => {
        const parsed = parseLicenceKey(key, publicKeys);
        const next = statusOf(parsed, clock.now().getTime());
        if (!parsed.ok || next.state !== "valid") {
          const why = next.reason ?? `the licence ended on ${next.licence?.expiresAt}`;
          throw new ApiError("invalid", `licence not saved: ${why}`);
        }
        const { id, holder, seats, plan, expiresAt } = parsed.payload;
        // The entry first: if it can't be written the file stays, and if the file can't the entry is taken back.
        await audit.change(async (_repos, record) => {
          await record({ action: "licence.set", target: id, data: { holder, plan, seats, expiresAt } });
          await writeAtomically(path, `${key.trim()}\n`);
        });
        stored = parsed;
        await events.emit("licence.set", parsed.payload.id, eventData(parsed.payload));
        return next;
      });
    },

    remove(): Promise<void> {
      return inTurn(async () => {
        if (!stored) return;
        const old = stored;
        await audit.change(async (_repos, record) => {
          await record({ action: "licence.remove", target: old.ok ? old.payload.id : null });
          await unlink(path).catch((e: NodeJS.ErrnoException) => {
            if (e.code !== "ENOENT") throw e;
          });
        });
        stored = null;
        await events.emit("licence.removed", old.ok ? old.payload.id : null, old.ok ? eventData(old.payload) : {});
      });
    },
  };
}

export type LicenceService = Awaited<ReturnType<typeof licenceService>>;
