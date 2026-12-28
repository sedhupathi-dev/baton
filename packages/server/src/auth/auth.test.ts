import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openStore, type Store } from "../store/db.ts";
import { createRepos } from "../store/repos/index.ts";
import { testAudit } from "../testing/audit.ts";
import { hashPassword, newToken, tokenHash, verifyPassword } from "./secrets.ts";
import { authService } from "./service.ts";

describe("secrets", () => {
  it("verifies the right password only", async () => {
    const stored = await hashPassword("correct horse");
    expect(stored.startsWith("scrypt$")).toBe(true);
    expect(await verifyPassword("correct horse", stored)).toBe(true);
    expect(await verifyPassword("wrong horse", stored)).toBe(false);
    expect(await verifyPassword("x", "garbage")).toBe(false);
  });
  it("makes distinct tokens and stores only a hash", () => {
    const a = newToken();
    expect(a).toMatch(/^bt_[A-Za-z0-9_-]{43}$/);
    expect(newToken()).not.toBe(a);
    expect(tokenHash(a)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("authService", () => {
  let store: Store;
  const clock = { now: () => new Date("2026-11-22T10:00:00.000Z") };
  beforeEach(async () => {
    store = await openStore(":memory:");
  });
  afterEach(() => store.close());

  it("refuses sign-in before a password is set", async () => {
    const auth = authService(createRepos(store.db), clock, { has: () => false }, testAudit(store.db, clock));
    await expect(auth.signIn(undefined, "whatever1")).rejects.toMatchObject({ code: "forbidden" });
  });
  it("signs in with the password and checks the token", async () => {
    const auth = authService(createRepos(store.db), clock, { has: () => false }, testAudit(store.db, clock));
    await auth.setPassword("long enough");
    await expect(auth.signIn(undefined, "nope nope")).rejects.toMatchObject({ code: "unauthorized" });
    const user = await auth.signIn(undefined, "long enough");
    const created = await auth.createToken("cli", { userId: user.id });
    expect(await auth.check(created.token)).toMatchObject({ id: created.id, lastUsedAt: "2026-11-22T10:00:00.000Z" });
    expect(await auth.check("bt_wrong")).toBeNull();
    await auth.revoke(created.id);
    expect(await auth.check(created.token)).toBeNull();
  });
  it("refuses short passwords", async () => {
    await expect(
      authService(createRepos(store.db), clock, { has: () => false }, testAudit(store.db, clock)).setPassword("short"),
    ).rejects.toMatchObject({
      code: "invalid",
    });
  });
});
