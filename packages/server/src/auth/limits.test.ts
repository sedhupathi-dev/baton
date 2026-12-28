import { describe, expect, it } from "vitest";
import { addressKey, CHECKS_AT_ONCE, CHECKS_WAITING, FIRST_WAIT_MS, MAX_WAIT_MS, signInLimits, WrongPassword } from "./limits.ts";

function setup() {
  let now = 0;
  const limits = signInLimits({ now: () => new Date(now) });
  let checked = 0;
  /** One try: `right` or `wrong`, or `wait N` when the password isn't even looked at. */
  const attempt = async (address: string | null, right = false, { name = "olive", outside = true } = {}) => {
    try {
      await limits.run({ address, name, outside }, async () => {
        checked++;
        if (!right) throw new WrongPassword("unauthorized", "wrong");
      });
      return "right";
    } catch (e) {
      if (e instanceof WrongPassword) return "wrong";
      return `wait ${(e as { details: { retryAfterSec: number } }).details.retryAfterSec}`;
    }
  };
  return {
    limits,
    attempt,
    checked: () => checked,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

const A = "203.0.113.1";
const B = "203.0.113.2";

describe("sign-in limits", () => {
  it("allows 5 wrong tries, then waits, doubling from 30 seconds to 15 minutes", async () => {
    const t = setup();
    for (let i = 0; i < 5; i++) expect(await t.attempt(A)).toBe("wrong");
    const waits: number[] = [];
    let wait = FIRST_WAIT_MS;
    for (let i = 0; i < 7; i++) {
      const before = t.checked();
      expect(await t.attempt(A, true)).toBe(`wait ${wait / 1000}`);
      expect(t.checked()).toBe(before); // the password isn't even checked
      waits.push(wait / 1000);
      t.advance(wait);
      expect(await t.attempt(A)).toBe("wrong");
      wait = Math.min(MAX_WAIT_MS, wait * 2);
    }
    expect(waits).toEqual([30, 60, 120, 240, 480, 900, 900]);
  });

  it("doesn't count tries made while waiting", async () => {
    const t = setup();
    for (let i = 0; i < 5; i++) await t.attempt(A);
    for (let i = 0; i < 50; i++) await t.attempt(A);
    t.advance(FIRST_WAIT_MS);
    expect(await t.attempt(A, true)).toBe("right");
  });

  it("starts over after a right password", async () => {
    const t = setup();
    for (let i = 0; i < 4; i++) await t.attempt(A);
    expect(await t.attempt(A, true)).toBe("right");
    for (let i = 0; i < 5; i++) expect(await t.attempt(A)).toBe("wrong");
    expect(await t.attempt(A)).toBe("wait 30");
  });

  it("counts a name across addresses, whatever its case", async () => {
    const t = setup();
    for (let i = 0; i < 5; i++) await t.attempt(`203.0.113.${10 + i}`, false, { name: "Olive" });
    expect(await t.attempt(B, true)).toBe("wait 30");
    expect(await t.attempt(B, true, { name: "sam" })).toBe("right");
  });

  it("counts an IPv6 /64 as one address", async () => {
    const t = setup();
    for (let i = 0; i < 5; i++) await t.attempt(`2001:db8:0:1::${i}`, false, { name: `n${i}` });
    expect(await t.attempt("2001:db8:0:1:ffff:ffff:ffff:ffff", true, { name: "other" })).toBe("wait 30");
    expect(await t.attempt("2001:db8:0:2::1", true, { name: "other" })).toBe("right");
    expect(addressKey("::1")).toBe("0:0:0:0::/64");
    expect(addressKey("2001:db8::1")).toBe(addressKey("2001:db8:0:0:5::"));
  });

  it("doesn't let one stranger keep a name waiting, however long they go on", async () => {
    const t = setup();
    for (let i = 0; i < 5; i++) await t.attempt(A);
    for (let i = 0; i < 20; i++) {
      t.advance(MAX_WAIT_MS);
      expect(await t.attempt(A)).toBe("wrong");
    }
    expect(await t.attempt(B, true)).toBe("right");
  });

  it("never makes a name wait longer than 15 minutes for others' tries", async () => {
    const t = setup();
    for (let i = 0; i < 40; i++) {
      await t.attempt(`198.51.100.${i}`);
      t.advance(MAX_WAIT_MS - 1000);
      await t.attempt(`198.51.101.${i}`);
      t.advance(1000);
    }
    t.advance(MAX_WAIT_MS);
    expect(await t.attempt(B, true)).toBe("right");
  });

  it("doesn't make an address wait for a name it has signed in as before", async () => {
    const t = setup();
    expect(await t.attempt(B, true)).toBe("right");
    for (let i = 0; i < 30; i++) {
      await t.attempt(`198.51.100.${i}`);
      t.advance(MAX_WAIT_MS);
    }
    await t.attempt("198.51.100.200");
    expect(await t.attempt("198.51.100.201", true)).toMatch(/^wait/);
    expect(await t.attempt(B, true)).toBe("right");
  });

  it("keeps tries from outside and from the local network apart", async () => {
    const t = setup();
    for (let i = 0; i < 9; i++) await t.attempt(`198.51.100.${i}`);
    expect(await t.attempt(B, true)).toMatch(/^wait/);
    expect(await t.attempt("192.168.1.5", true, { outside: false })).toBe("right");
  });

  it("has no limit for the local socket", async () => {
    const t = setup();
    for (let i = 0; i < 50; i++) expect(await t.attempt(null)).toBe("wrong");
    expect(await t.attempt(null, true)).toBe("right");
  });

  it("gives many tries at once no more than the free ones", async () => {
    const t = setup();
    const results = await Promise.all(Array.from({ length: 100 }, () => t.attempt(A)));
    expect(t.checked()).toBe(5);
    expect(results.filter((r) => r === "wrong")).toHaveLength(5);
  });

  it("never runs more than 4 checks at once, and turns away what can't wait", async () => {
    const t = setup();
    let running = 0;
    let most = 0;
    let started = 0;
    const finish: (() => void)[] = [];
    const check = async () => {
      started++;
      most = Math.max(most, ++running);
      await new Promise<void>((resolve) => finish.push(resolve));
      running--;
    };
    const all = Array.from({ length: 100 }, (_, i) =>
      t.limits.run({ address: `198.51.100.${i}`, name: `user${i}`, outside: true }, check).then(
        () => "right",
        () => "turned away",
      ),
    );
    await new Promise((r) => setImmediate(r));
    expect(started).toBe(CHECKS_AT_ONCE);
    // The local socket has no limit, but it takes its turn.
    const local = t.limits.run({ address: null, name: "admin", outside: false }, check);
    for (let i = 0; i < 200; i++) {
      finish.shift()?.();
      await new Promise((r) => setImmediate(r));
    }
    await local;
    const results = await Promise.all(all);
    expect(most).toBe(CHECKS_AT_ONCE);
    expect(results.filter((r) => r === "right")).toHaveLength(CHECKS_AT_ONCE + CHECKS_WAITING);
    expect(started).toBe(CHECKS_AT_ONCE + CHECKS_WAITING + 1);
  });

  it("forgets old addresses and names", async () => {
    const t = setup();
    for (let i = 0; i < 100; i++) {
      await t.attempt(`198.51.100.${i}`, false, { name: `user${i}` });
      t.limits.shouldReport(`198.51.100.${i}`);
    }
    expect(t.limits.size()).toBe(300);
    t.advance(25 * 60 * 60_000);
    await t.attempt(A, true);
    expect(t.limits.size()).toBeLessThanOrEqual(2);
  });

  it("reports an address's failures at most once a minute", () => {
    const t = setup();
    expect(t.limits.shouldReport(A)).toBe(true);
    expect(t.limits.shouldReport(A)).toBe(false);
    expect(t.limits.shouldReport(B)).toBe(true);
    t.advance(60_000);
    expect(t.limits.shouldReport(A)).toBe(true);
  });
});
