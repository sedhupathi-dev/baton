import { describe, expect, it } from "vitest";
import {
  type AuditFields,
  type AuditRow,
  CUT_ACTION,
  chainChecker,
  entryBytes,
  entryHash,
  FIRST_PREV_HASH,
  fitData,
  MAX_DATA_BYTES,
  nextEntry,
} from "./chain.ts";

const fields = (over: Partial<AuditFields> = {}): AuditFields => ({
  at: "2026-11-22T10:00:00.000Z",
  user: "admin",
  via: "web",
  address: null,
  action: "group.create",
  target: "team",
  data: "{}",
  ...over,
});

function log(n: number): AuditRow[] {
  const rows: AuditRow[] = [];
  for (let i = 0; i < n; i++) rows.push(nextEntry(rows.at(-1) ?? null, fields({ target: `t${i}` })));
  return rows;
}
const check = (rows: AuditRow[]) => {
  const checker = chainChecker();
  for (const r of rows) checker.add(r);
  return checker.result();
};

describe("the audit chain", () => {
  it("hashes exactly the documented bytes", () => {
    const row = nextEntry(null, fields({ user: null, data: '{"a":1}' }));
    expect(entryBytes(row).toString("utf8")).toBe(
      `["baton.audit.1",1,"2026-11-22T10:00:00.000Z",null,"web",null,"group.create","team","{\\"a\\":1}","${FIRST_PREV_HASH}"]`,
    );
  });

  it("gives different bytes for entries that differ, also where separators or empty values could mix up", () => {
    const variants: Partial<AuditFields>[] = [
      {},
      { user: null },
      { user: "" },
      { user: "null" },
      { address: "" },
      { target: null },
      { target: "" },
      { user: 'a","b', via: "c" },
      { user: "a", via: 'b","c' },
      { user: "ab", via: "c" },
      { user: "a", via: "bc" },
      { target: "x\ny" },
      { target: "x\\ny" },
    ];
    const bytes = variants.map((v) => entryBytes({ id: 1, prevHash: FIRST_PREV_HASH, ...fields(v) }).toString("hex"));
    expect(new Set(bytes).size).toBe(variants.length);
  });

  it("never hashes what the database can't give back", () => {
    const row = nextEntry(null, fields({ target: "a\ud800b\u0000c" }));
    expect(row.target).toBe("a\ufffdb\ufffdc");
    expect(entryHash(row)).toBe(row.hash);
  });

  it("finds nothing wrong with a whole log, or an empty one", () => {
    const rows = log(5);
    expect(check(rows)).toMatchObject({ ok: true, entries: 5, firstId: 1, lastId: 5, lastHash: rows[4]?.hash, broken: null });
    expect(check([])).toMatchObject({ ok: true, entries: 0, lastHash: null, broken: null });
  });

  it.each(["at", "user", "via", "address", "action", "target", "data", "prevHash", "hash"] as const)("finds a changed %s", (key) => {
    const rows = log(5);
    rows[2] = { ...(rows[2] as AuditRow), [key]: "something else" };
    expect(check(rows)).toMatchObject({ ok: false, lastHash: null, broken: { id: 3 } });
  });

  it("finds a changed entry whose hash was made again, at the one after it", () => {
    const rows = log(5);
    const changed = { ...(rows[2] as AuditRow), target: "other" };
    rows[2] = { ...changed, hash: entryHash(changed) };
    expect(check(rows).broken?.id).toBe(4);
  });

  it("finds a removed, a swapped and a renumbered entry, and missing oldest ones", () => {
    const rows = log(6);
    expect(check(rows.filter((r) => r.id !== 3)).broken).toMatchObject({ id: 4, reason: "entries 3 to 3 are missing" });
    const [a, b, c, d, e, f] = rows as [AuditRow, AuditRow, AuditRow, AuditRow, AuditRow, AuditRow];
    expect(check([a, b, d, c, e, f]).broken?.id).toBe(4);
    // Swapped with their numbers, as they would be read after someone exchanged the ids.
    expect(check([a, b, { ...d, id: 3 }, { ...c, id: 4 }, e, f]).broken?.id).toBe(3);
    expect(check(rows.slice(2)).broken).toMatchObject({ id: 3 });
  });

  it("accepts removed oldest entries that a cut entry vouches for, and no others", () => {
    const rows = log(5);
    const cut = (through: number, hash: string) =>
      nextEntry(rows.at(-1) ?? null, fields({ action: CUT_ACTION, data: JSON.stringify({ through, hash }) }));
    const third = rows[2] as AuditRow;
    expect(check([...rows.slice(3), cut(3, third.hash)])).toMatchObject({ ok: true, firstId: 4, cutThrough: 3 });
    expect(check([...rows.slice(3), cut(2, third.hash)]).ok).toBe(false);
    expect(check([...rows.slice(3), cut(3, rows[1]?.hash ?? "")]).ok).toBe(false);
  });

  it("keeps data to 4 KB", () => {
    for (const data of [
      { a: "x".repeat(10_000) },
      { list: Array.from({ length: 2000 }, (_, i) => `item ${i}`) },
      { a: "é".repeat(3000) },
    ]) {
      const text = fitData(data);
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_DATA_BYTES);
      expect(() => JSON.parse(text)).not.toThrow();
    }
    expect(fitData({ a: "short" })).toBe('{"a":"short"}');
  });
});
