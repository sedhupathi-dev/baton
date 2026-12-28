import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Repos } from "../store/repos/index.ts";
import { testLicenceKeys } from "../testing/licence-keys.ts";
import { licenceService } from "./service.ts";

const keys = testLicenceKeys();
const DAY_MS = 24 * 60 * 60 * 1000;

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "baton-licence-"));
});
afterEach(() => rm(home, { recursive: true, force: true }));

async function service(at = "2026-12-01T00:00:00.000Z") {
  let now = Date.parse(at);
  const emitted: unknown[][] = [];
  const licence = await licenceService({
    audit: { change: (fn) => fn({} as Repos, async () => {}) },
    home,
    publicKeys: keys.publicKeys,
    clock: { now: () => new Date(now) },
    events: {
      emit: async (type, subject, data = {}) => {
        emitted.push([type, subject, data]);
        return { id: emitted.length, at: new Date(now).toISOString(), type, subject, data };
      },
    },
  });
  return {
    licence,
    emitted,
    at: (time: number) => {
      now = time;
    },
  };
}
const file = () => join(home, "licence.key");

describe("licence service", () => {
  it("starts with none, stores a key for this user only, keeps it, and removes it", async () => {
    const { licence, emitted } = await service();
    expect(licence.status()).toEqual({ state: "none", reason: null, licence: null });
    expect(licence.has("team")).toBe(false);

    const key = keys.licence();
    const status = await licence.set(` ${key}\n`);
    expect(status).toEqual({ state: "valid", reason: null, licence: { ...keys.payload(), graceEndsAt: "2027-11-15T00:00:00.000Z" } });
    expect(licence.has("team")).toBe(true);
    expect((await stat(file())).mode & 0o777).toBe(0o600);
    expect(await readFile(file(), "utf8")).toBe(`${key}\n`);
    expect(await readdir(home)).toEqual(["licence.key"]);
    expect((await service()).licence.status()).toEqual(status);

    await licence.remove();
    await licence.remove();
    expect(licence.status().state).toBe("none");
    expect(await readdir(home)).toEqual([]);
    expect(emitted.map(([type, subject]) => [type, subject])).toEqual([
      ["licence.set", "lic_1"],
      ["licence.removed", "lic_1"],
    ]);
    for (const part of key.split(".").slice(1)) expect(JSON.stringify([emitted, status])).not.toContain(part);
  });

  it("goes from valid to grace to expired without a restart", async () => {
    const s = await service();
    await s.licence.set(keys.licence());
    const expires = Date.parse("2027-11-01T00:00:00.000Z");
    const states = (time: number) => {
      s.at(time);
      return [s.licence.status().state, s.licence.has("team")];
    };
    expect(states(expires - 1000)).toEqual(["valid", true]);
    expect(states(expires + 1000)).toEqual(["grace", true]);
    expect(states(expires + 14 * DAY_MS - 1000)).toEqual(["grace", true]);
    expect(states(expires + 14 * DAY_MS + 1000)).toEqual(["expired", false]);
    // Expiry changes nothing on disk.
    expect(await readFile(file(), "utf8")).toContain("BATON1.");
  });

  it("is invalid while the clock is more than a day behind the issue date", async () => {
    const s = await service();
    await s.licence.set(keys.licence());
    const issued = Date.parse("2026-11-01T00:00:00.000Z");
    s.at(issued - DAY_MS);
    expect(s.licence.status().state).toBe("valid");
    s.at(issued - DAY_MS - 1000);
    expect(s.licence.status()).toMatchObject({ state: "invalid", reason: expect.stringContaining("check the server's clock") });
    expect(s.licence.has("team")).toBe(false);
  });

  it("refuses a key that isn't valid now and keeps the old one", async () => {
    const { licence, emitted } = await service();
    const good = keys.licence();
    await licence.set(good);
    const bad = [
      "nonsense",
      testLicenceKeys().licence(),
      keys.licence({ expiresAt: "2026-11-30T00:00:00.000Z" }), // in its grace days
      keys.licence({ expiresAt: "2026-11-02T00:00:00.000Z", graceDays: 0 }),
      keys.licence({ issuedAt: "2027-01-01T00:00:00.000Z" }),
    ];
    for (const key of bad) await expect(licence.set(key)).rejects.toThrow(/^licence not saved: /);
    expect(licence.status()).toMatchObject({ state: "valid", licence: { id: "lic_1" } });
    expect(await readFile(file(), "utf8")).toBe(`${good}\n`);
    expect(emitted).toHaveLength(1);
  });

  it("keeps the last of two keys set at once, in the file and in memory", async () => {
    const { licence } = await service();
    await Promise.all([licence.set(keys.licence({ id: "first" })), licence.set(keys.licence({ id: "second" }))]);
    expect(licence.status().licence?.id).toBe("second");
    expect((await service()).licence.status().licence?.id).toBe("second");
  });

  it("starts with a broken, huge or unreadable file, and can replace a broken one", async () => {
    for (const content of ["garbage", "x".repeat(100_000), ""]) {
      await writeFile(file(), content);
      const { licence } = await service();
      expect(licence.status()).toMatchObject({ state: "invalid", licence: null });
      expect(licence.has("team")).toBe(false);
      await licence.set(keys.licence());
      expect(licence.status().state).toBe("valid");
    }
    await rm(file());
    await mkdir(file());
    expect((await service()).licence.status()).toMatchObject({ state: "invalid", reason: "licence.key isn't a regular file" });
  });
});
