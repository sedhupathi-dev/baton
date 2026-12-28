/** The server removes old audit entries itself. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { startServer } from "./app.ts";
import { homePaths } from "./config/home.ts";
import { openStore } from "./store/db.ts";
import { testAudit } from "./testing/audit.ts";

it("cuts entries older than auditDays when it starts", async () => {
  const home = await mkdtemp(join(tmpdir(), "baton-retention-"));
  const paths = homePaths(home);
  try {
    const before = await openStore(paths.db);
    await testAudit(before.db, { now: () => new Date("2000-01-01T00:00:00.000Z") }).record({ action: "old" });
    await before.close();
    const server = await startServer({
      home,
      host: "127.0.0.1",
      port: 0,
      display: { ensure: async () => ({ kind: "xvfb", display: 99 }) },
    });
    await server.stop();
    const after = await openStore(paths.db);
    const actions = (await testAudit(after.db).page({}, { limit: 100 })).map((e) => e.action);
    await after.close();
    expect(actions).toEqual(["audit.cut"]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 60_000);
