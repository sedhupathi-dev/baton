import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { sql } from "kysely";
import { describe, expect, it, vi } from "vitest";
import { secretMasker } from "../secrets/mask.ts";
import { openStore } from "../store/db.ts";
import { asActor } from "./actor.ts";
import { entryHash } from "./chain.ts";
import { auditLog } from "./log.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

async function setup({ path = ":memory:", secrets = [] as string[] } = {}) {
  const store = await openStore(path);
  let now = new Date("2026-11-22T10:00:00.000Z");
  const errors: string[] = [];
  let readable = true;
  const audit = auditLog({
    db: store.db,
    clock: { now: () => now },
    mask: async () => {
      if (!readable) throw new Error("no key");
      return (extra = []) => secretMasker([...secrets, ...extra]);
    },
    onError: (context) => errors.push(context),
  });
  return {
    store,
    audit,
    errors,
    breakKey: () => {
      readable = false;
    },
    advance: (days: number) => {
      now = new Date(now.getTime() + days * DAY_MS);
    },
    rows: async () => (await audit.page({}, { limit: 1000 })).reverse(),
  };
}

describe("the audit log", () => {
  it("records who, and masks every text", async () => {
    const t = await setup({ secrets: ["Marten-7731"] });
    await asActor({ user: "olive", via: "token:Marten-7731", address: "192.0.2.7" }, () =>
      t.audit.record({ action: "group.create", target: "Marten-7731", data: { note: "has Marten-7731 in it" } }),
    );
    await t.audit.record({ action: "run.start" });
    expect(await t.rows()).toMatchObject([
      { id: 1, user: "olive", via: "token:[secret]", address: "192.0.2.7", target: "[secret]", data: '{"note":"has [secret] in it"}' },
      { id: 2, user: null, via: "system", address: null, target: null, data: "{}" },
    ]);
    expect((await t.audit.check()).ok).toBe(true);
    await t.store.close();
  });

  it("leaves out what it can't mask, and is still written", async () => {
    const t = await setup();
    t.breakKey();
    await asActor({ user: "olive", via: "token:laptop", address: null }, () =>
      t.audit.record({ action: "group.create", target: "team", data: { a: "b" } }),
    );
    const [row] = await t.rows();
    expect(row).toMatchObject({ user: "olive", via: "token", action: "group.create" });
    expect(row?.target).toContain("hidden");
    expect(row?.data).toContain("hidden");
    expect(t.errors).toEqual(["masking an audit entry"]);
    await t.store.close();
  });

  it("makes no change without its entry, and no entry without its change", async () => {
    const t = await setup();
    await expect(
      t.audit.change(async (repos, record) => {
        await repos.groups.create({ id: "g1", name: "team", createdAt: "x", settings: {} });
        await record({ action: "group.create", target: "team" });
        throw new Error("after both");
      }),
    ).rejects.toThrow("after both");
    await sql`create trigger no_audit before insert on audit begin select raise(abort, 'full'); end`.execute(t.store.db);
    await expect(
      t.audit.change(async (repos, record) => {
        await repos.groups.create({ id: "g1", name: "team", createdAt: "x", settings: {} });
        await record({ action: "group.create", target: "team" });
      }),
    ).rejects.toThrow("full");
    expect(await t.store.db.selectFrom("groups").selectAll().execute()).toEqual([]);
    expect(await t.rows()).toEqual([]);
    await t.audit.attempt({ action: "session.delete" });
    expect(t.errors).toEqual(["writing the audit log"]);
    await t.store.close();
  });

  it("writes attempts nothing waits for, in order, and says when they are over", async () => {
    const t = await setup();
    for (let i = 0; i < 20; i++) void asActor({ user: `u${i}`, via: "web", address: null }, () => t.audit.attempt({ action: "a" }));
    await t.audit.settled();
    expect((await t.rows()).map((r) => r.user)).toEqual(Array.from({ length: 20 }, (_, i) => `u${i}`));
    await t.store.close();
    expect(t.errors).toEqual([]);
  });

  it("keeps one chain when many write at once", async () => {
    const t = await setup();
    await Promise.all(Array.from({ length: 50 }, (_, i) => t.audit.record({ action: "a", target: `${i}` }, { action: "b" })));
    expect(await t.audit.check()).toMatchObject({ ok: true, entries: 100 });
    await t.store.close();
  });

  it("keeps one chain when two processes write the same file at once", { timeout: 90_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "baton-audit-"));
    const path = join(dir, "baton.db");
    await (await openStore(path)).close();
    const script = `
      import { openStore } from ${JSON.stringify(new URL("../store/db.ts", import.meta.url).href)};
      import { auditLog } from ${JSON.stringify(new URL("./log.ts", import.meta.url).href)};
      const store = await openStore(${JSON.stringify(path)}, { migrate: false });
      const audit = auditLog({ db: store.db, clock: { now: () => new Date() }, mask: async () => () => Object.assign((v) => v, { empty: true }) });
      for (let i = 0; i < 40; i++) await audit.record({ action: "a" });
      await store.close();
    `;
    const writer = () => promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], { timeout: 60_000 });
    await Promise.all([writer(), writer(), writer()]);
    const t = await setup({ path });
    expect(await t.audit.check()).toMatchObject({ ok: true, entries: 120 });
    await t.store.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("finds rows changed, removed or swapped in the database", async () => {
    for (const [statement, id] of [
      [sql`update audit set target = 'x' where id = 3`, 3],
      [sql`delete from audit where id = 3`, 4],
      [sql`update audit set id = case id when 3 then -1 when 4 then 3 end where id in (3, 4)`, -1],
      [sql`delete from audit where id <= 2`, 3],
    ] as const) {
      const t = await setup();
      for (let i = 0; i < 5; i++) await t.audit.record({ action: "a" });
      await statement.execute(t.store.db);
      expect((await t.audit.check()).broken?.id, String(id)).toBe(id);
      await t.store.close();
    }
  });

  it("cuts off old entries and can still be checked, also when all of them were old", async () => {
    const t = await setup({ secrets: ["0000"] });
    for (let i = 0; i < 3; i++) await t.audit.record({ action: "old" });
    t.advance(40);
    expect(await t.audit.cut(30)).toBe(3);
    expect(await t.rows()).toMatchObject([{ id: 4, action: "audit.cut", via: "system" }]);
    expect(await t.audit.check()).toMatchObject({ ok: true, firstId: 4, cutThrough: 3 });
    await t.audit.record({ action: "new" });
    t.advance(40);
    await t.audit.record({ action: "newer" });
    expect(await t.audit.cut(30)).toBe(2);
    expect(await t.audit.cut(30)).toBe(0);
    expect(await t.audit.check()).toMatchObject({ ok: true, firstId: 6, lastId: 7, cutThrough: 5 });
    await t.store.close();
  });

  describe("walking while old entries are cut", () => {
    /** 1,500 entries from 40 days ago and 1,000 of today, and a walk that has given out its first 1,000. */
    async function started(filter: { action?: string } = {}) {
      const t = await setup();
      const some = (length: number) => t.audit.record(...Array.from({ length }, () => ({ action: "a" })));
      await some(1500);
      t.advance(40);
      await some(1000);
      const walk = t.audit.walk(filter);
      expect((await walk.next()).value?.at(-1)?.id).toBe(1000);
      return { ...t, walk };
    }
    const rest = async (walk: AsyncGenerator<{ id: number }[]>) => {
      const ids: number[] = [];
      for await (const rows of walk) ids.push(...rows.map((r) => r.id));
      return ids;
    };

    it.each([{}, { action: "a" }])("fails where entries it hadn't given out are gone (filter %o)", async (filter) => {
      const t = await started(filter);
      expect(await t.audit.cut(30)).toBe(1500);
      await expect(rest(t.walk)).rejects.toThrow("older entries were removed while this export was being made; start it again");
      await t.store.close();
    });

    it("fails where everything it hadn't given out is gone", async () => {
      const t = await started();
      t.advance(40);
      expect(await t.audit.cut(30)).toBe(2500);
      await expect(rest(t.walk)).rejects.toThrow("older entries were removed");
      await t.store.close();
    });

    it("goes on where only entries it had given out are gone", async () => {
      const t = await started();
      await t.store.db.updateTable("audit").set({ at: "2027-01-01T00:00:00.000Z" }).where("id", ">", 1000).execute();
      expect(await t.audit.cut(30)).toBe(1000);
      expect(await rest(t.walk)).toEqual(Array.from({ length: 1500 }, (_, i) => 1001 + i));
      await t.store.close();
    });
  });

  it.each([
    ["is fine", null, /changed/],
    ["is changed too", sql`update audit set target = 'y' where action = 'audit.cut'`, /entries before 3 are missing/],
    ["is gone", sql`delete from audit where action = 'audit.cut'`, /entries before 3 are missing/],
  ])("after a cut, reports a changed entry for what it is, where the cut entry %s", async (_name, more, reason) => {
    const t = await setup();
    await t.audit.record({ action: "old" }, { action: "old" });
    t.advance(40);
    await t.audit.record({ action: "a" }, { action: "a" }, { action: "a" });
    expect(await t.audit.cut(30)).toBe(2);
    await sql`update audit set target = 'x' where id = 4`.execute(t.store.db);
    await more?.execute(t.store.db);
    const result = await t.audit.check();
    expect(result).toMatchObject({ ok: false, lastHash: null });
    if (more === null) {
      expect(result).toMatchObject({ entries: 2, lastId: 3, cutThrough: 2, broken: { id: 4 } });
      expect(result.broken?.reason).toContain("the entry was changed");
    } else expect(result.broken?.reason).toMatch(reason);
    await t.store.close();
  });

  it.each([
    ["removed", /entries 8 to 8 are missing/],
    ["changed, with its hash made to fit", /doesn't follow the entry before it/],
  ])("after a cut, names the cut entry where the one before it is %s", async (how, reason) => {
    const t = await setup();
    await t.audit.record({ action: "old" }, { action: "old" });
    t.advance(40);
    await t.audit.record(...Array.from({ length: 6 }, () => ({ action: "a" })));
    expect(await t.audit.cut(30)).toBe(2);
    if (how === "removed") await sql`delete from audit where id = 8`.execute(t.store.db);
    else {
      const row = (await t.rows()).find((r) => r.id === 8);
      if (!row) throw new Error("no entry 8");
      const changed = { ...row, target: "x" };
      await t.store.db
        .updateTable("audit")
        .set({ target: "x", hash: entryHash(changed) })
        .where("id", "=", 8)
        .execute();
    }
    const result = await t.audit.check();
    expect(result).toMatchObject({ ok: false, lastHash: null, cutThrough: 2, broken: { id: 9 } });
    expect(result.broken?.reason).toMatch(reason);
    await t.store.close();
  });

  it("masks an entry's own values and the stored ones at once", async () => {
    const t = await setup({ secrets: ["old oak Marten 7731"] });
    await t.audit.record({ action: "run.page", target: "old oak Marten 7731", data: { text: "old oak Marten 7731" }, extra: ["Marten"] });
    expect(await t.rows()).toMatchObject([{ target: "[secret]", data: '{"text":"[secret]"}' }]);
    await t.audit.record({ action: "run.page", target: "r1", data: { text: "Marten" }, extra: null });
    expect((await t.rows()).at(-1)).toMatchObject({ target: "r1", data: expect.stringContaining("hidden") });
    await t.store.close();
  });

  it("builds its maskers and uses each once before the transaction", async () => {
    const store = await openStore(":memory:");
    const order: string[] = [];
    const audit = auditLog({
      db: store.db,
      clock: { now: () => new Date("2026-11-22T10:00:00.000Z") },
      mask:
        async () =>
        (extra = []) => {
          order.push(`build ${extra.join()}`);
          const masker = secretMasker(extra);
          const used = <T>(value: T): T => {
            order.push(`use ${extra.join()}`);
            return masker(value);
          };
          return Object.assign(used, { empty: masker.empty });
        },
    });
    const transaction = store.db.transaction.bind(store.db);
    vi.spyOn(store.db, "transaction").mockImplementation(() => {
      order.push("transaction");
      return transaction();
    });
    const before = () => order.slice(0, order.indexOf("transaction"));
    await audit.record({ action: "a", extra: ["Marten"] });
    expect(before()).toEqual(["build ", "use ", "build Marten", "use Marten"]);

    order.length = 0;
    const entry = { action: "b", data: { text: "Heron" }, extra: ["Heron"] };
    await audit.change(async (_repos, add) => add(entry), [entry]);
    expect(before()).toEqual(["build ", "use ", "build Heron", "use Heron"]);
    expect(order.filter((o) => o.startsWith("build"))).toHaveLength(2);
    expect((await audit.page({}, { limit: 1 }))[0]?.data).toBe('{"text":"[secret]"}');
    await store.close();
  });

  it("walks every entry in batches, oldest first", async () => {
    const t = await setup();
    await t.audit.record(...Array.from({ length: 2500 }, () => ({ action: "a" })));
    const seen: number[] = [];
    for await (const rows of t.audit.walk()) seen.push(...rows.map((r) => r.id));
    expect(seen).toEqual(Array.from({ length: 2500 }, (_, i) => i + 1));
    await t.store.close();
  });
});
