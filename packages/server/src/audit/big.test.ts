/** A year of a busy server: the log still lists and checks in good time. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openStore, type Store } from "../store/db.ts";
import type { AuditFilter } from "../store/repos/audit.ts";
import { testAudit } from "../testing/audit.ts";

const ENTRIES = 100_000;

describe("100,000 entries", { timeout: 180_000 }, () => {
  let dir: string;
  let store: Store;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "baton-audit-big-"));
    store = await openStore(join(dir, "baton.db"));
    const audit = testAudit(store.db);
    for (let i = 0; i < ENTRIES / 1000; i++)
      await audit.record(
        ...Array.from({ length: 1000 }, (_, n) => ({
          action: n % 100 === 0 ? "rare" : "run.page",
          target: `r_${i}`,
          data: { kind: "click", target: { role: "button", name: "Save" } },
        })),
      );
  }, 180_000);
  afterAll(async () => {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  });

  // Generous limits, for a shared machine: on a quiet one each is a small part of this.
  it("lists a page, filtered or not, in under 5 seconds", async () => {
    const audit = testAudit(store.db);
    const filters: AuditFilter[] = [{}, { action: "rare" }, { target: "r_3" }, { user: "nobody" }, { to: "2000-01-01T00:00:00.000Z" }];
    for (const filter of filters) {
      const from = performance.now();
      await audit.page(filter, { limit: 100 });
      expect(performance.now() - from, JSON.stringify(filter)).toBeLessThan(5000);
    }
  });

  it("checks the whole chain in under 60 seconds", async () => {
    const from = performance.now();
    expect(await testAudit(store.db).check()).toMatchObject({ ok: true, entries: ENTRIES });
    expect(performance.now() - from).toBeLessThan(60_000);
  });
});
