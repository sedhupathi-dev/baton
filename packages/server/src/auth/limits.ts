/**
 * Limits on password checks, in memory and without I/O: waits after wrong tries, per address and per user name, and
 * how many checks may run at once.
 */
import { isIP } from "node:net";
import { ApiError } from "@baton/shared";
import type { Clock } from "../clock.ts";

/** Thrown by a check whose password was wrong: what counts against the limits. */
export class WrongPassword extends ApiError {}

/** Wrong tries before there is a wait. */
export const FREE_TRIES = 5;
export const FIRST_WAIT_MS = 30_000;
export const MAX_WAIT_MS = 15 * 60_000;
/** Each check takes some 32 MB of memory. */
export const CHECKS_AT_ONCE = 4;
/** Checks that may wait for their turn before the next is turned away. */
export const CHECKS_WAITING = 32;

const FORGET_MS = 24 * 60 * 60_000;
const KNOWN_MS = 30 * FORGET_MS;
const REPORT_EVERY_MS = 60_000;
/** Addresses and names remembered at most, each. */
const MAX_ENTRIES = 10_000;
const KNOWN_PER_NAME = 20;

export type Attempt = {
  /** Null: the local socket, which has no limit (it still waits its turn). */
  address: string | null;
  name: string;
  /** Tries from outside never make the local network wait for a name, and the other way round. */
  outside: boolean;
};

/** IPv6 addresses count by their /64: one customer has all of it. */
export function addressKey(address: string): string {
  if (isIP(address) !== 6) return address;
  const [head = "", tail] = address.split("::");
  const groups = (part: string | undefined) => (part ? part.split(":") : []);
  const first = groups(head);
  const last = groups(tail);
  const all = tail === undefined ? first : [...first, ...Array<string>(Math.max(0, 8 - first.length - last.length)).fill("0"), ...last];
  return `${all.slice(0, 4).join(":")}::/64`;
}

type Count = { failures: number; pending: number; until: number; last: number };

/** Wrong tries per key. A try still being checked counts too, so that many at once get no more of them. */
function counter() {
  const entries = new Map<string, Count>();
  const idle = (e: Count, now: number) => e.pending === 0 && e.until <= now && (e.failures === 0 || now - e.last >= FORGET_MS);
  return {
    get(key: string, now: number): Count {
      let entry = entries.get(key);
      if (entry && idle(entry, now)) entry = undefined;
      entries.delete(key); // the oldest come first
      entry ??= { failures: 0, pending: 0, until: 0, last: now };
      if (entries.size >= MAX_ENTRIES) {
        const all = [...entries];
        const drop = all.find(([, e]) => e.pending === 0 && e.failures < FREE_TRIES) ?? all.find(([, e]) => e.pending === 0);
        if (drop) entries.delete(drop[0]);
      }
      entries.set(key, entry);
      return entry;
    },
    room: (e: Count) => e.pending < Math.max(1, FREE_TRIES - e.failures),
    fail(e: Count, now: number) {
      e.failures++;
      e.last = now;
      if (e.failures >= FREE_TRIES) e.until = now + Math.min(MAX_WAIT_MS, FIRST_WAIT_MS * 2 ** (e.failures - FREE_TRIES));
    },
    clear(e: Count) {
      e.failures = 0;
      e.until = 0;
    },
    sweep(now: number) {
      for (const [key, e] of entries) if (idle(e, now)) entries.delete(key);
    },
    get size() {
      return entries.size;
    },
  };
}

function turns() {
  let running = 0;
  const waiting: (() => void)[] = [];
  return {
    full: () => running >= CHECKS_AT_ONCE && waiting.length >= CHECKS_WAITING,
    async run<T>(job: () => Promise<T>): Promise<T> {
      if (running < CHECKS_AT_ONCE) running++;
      else await new Promise<void>((resolve) => waiting.push(resolve));
      try {
        return await job();
      } finally {
        const next = waiting.shift();
        if (next) next();
        else running--;
      }
    },
  };
}

const tooMany = (waitMs: number) => {
  const retryAfterSec = Math.max(1, Math.ceil(waitMs / 1000));
  const message = waitMs > 0 ? `too many wrong tries: try again in ${retryAfterSec} seconds` : "busy signing in: try again in a moment";
  return new ApiError("too_many", message, { retryAfterSec });
};

export function signInLimits(clock: Clock) {
  const addresses = counter();
  const names = counter();
  const checks = turns();
  /** Where each name has signed in from: those addresses don't wait for what others do to the name. */
  const known = new Map<string, Map<string, number>>();
  const reported = new Map<string, number>();
  let swept = 0;

  function sweep(now: number) {
    if (now - swept < REPORT_EVERY_MS) return;
    swept = now;
    addresses.sweep(now);
    names.sweep(now);
    for (const [address, at] of reported) if (now - at >= REPORT_EVERY_MS) reported.delete(address);
    for (const [name, from] of known) {
      for (const [address, at] of from) if (now - at >= KNOWN_MS) from.delete(address);
      if (from.size === 0) known.delete(name);
    }
  }

  function remember(name: string, address: string, now: number) {
    const from = known.get(name) ?? new Map<string, number>();
    from.delete(address);
    from.set(address, now);
    const oldest = from.keys().next().value;
    if (from.size > KNOWN_PER_NAME && oldest !== undefined) from.delete(oldest);
    known.set(name, from);
  }

  return {
    /** Runs a password check if its address and name may try now; `check` throws `WrongPassword` for a wrong one. */
    async run<T>({ address, name, outside }: Attempt, check: () => Promise<T>): Promise<T> {
      if (address === null) return checks.run(check);
      const now = clock.now().getTime();
      sweep(now);
      const from = addressKey(address);
      const who = `${outside ? "outside" : "lan"}:${name.toLowerCase()}`;
      const a = addresses.get(from, now);
      const n = names.get(who, now);
      const familiar = known.get(who)?.has(from) === true;
      // An address that has had its free tries no longer adds to the name's: one stranger can't keep a name waiting.
      const counts = a.failures < FREE_TRIES;
      const waitMs = Math.max(a.until - now, familiar ? 0 : n.until - now, 0);
      if (waitMs > 0 || !addresses.room(a) || (counts && !familiar && !names.room(n)) || checks.full()) throw tooMany(waitMs);
      a.pending++;
      if (counts) n.pending++;
      try {
        const result = await checks.run(check);
        addresses.clear(a);
        names.clear(n);
        remember(who, from, clock.now().getTime());
        return result;
      } catch (e) {
        if (e instanceof WrongPassword) {
          const at = clock.now().getTime();
          addresses.fail(a, at);
          if (counts) names.fail(n, at);
        }
        throw e;
      } finally {
        a.pending--;
        if (counts) n.pending--;
      }
    },
    /** True at most once a minute for an address: whether to record its failed try. */
    shouldReport(address: string): boolean {
      const now = clock.now().getTime();
      const key = addressKey(address);
      const last = reported.get(key);
      if (last !== undefined && now - last < REPORT_EVERY_MS) return false;
      if (reported.size >= MAX_ENTRIES) reported.delete(reported.keys().next().value ?? key);
      reported.set(key, now);
      return true;
    },
    /** How much is remembered (for tests). */
    size: () => addresses.size + names.size + reported.size,
  };
}
export type SignInLimits = ReturnType<typeof signInLimits>;
