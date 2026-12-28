import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chromeProfileFiles } from "./profile-files.ts";

describe("a profile's Chrome preferences", () => {
  let dir: string;
  let file: string;
  const read = async () => JSON.parse(await readFile(file, "utf8")) as unknown;
  const NEEDED = { exit_type: "Normal", exited_cleanly: true, password_manager_leak_detection: false };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "baton-profile-"));
    file = join(dir, "Default", "Preferences");
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("are set in a new profile, before Chrome's first start, for the owner only", async () => {
    await chromeProfileFiles.prepare(dir);
    expect(await read()).toEqual({ profile: NEEDED });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it("are set in an existing profile, keeping everything else", async () => {
    await mkdir(join(dir, "Default"));
    await writeFile(
      file,
      JSON.stringify({
        credentials_enable_service: true,
        profile: { name: "Person 1", exit_type: "Crashed", exited_cleanly: false, password_manager_leak_detection: true },
      }),
    );
    await chromeProfileFiles.prepare(dir);
    expect(await read()).toEqual({ credentials_enable_service: true, profile: { name: "Person 1", ...NEEDED } });
  });

  it.each(["{ not json", "", "[]", "null"])("are set when the file is damaged (%j), which is kept aside", async (damaged) => {
    await mkdir(join(dir, "Default"));
    await writeFile(file, damaged);
    await chromeProfileFiles.prepare(dir);
    expect(await read()).toEqual({ profile: NEEDED });
    expect(await readFile(`${file}.bad`, "utf8")).toBe(damaged);
  });

  it("stops the launch when they can't be read or set", async () => {
    await mkdir(file, { recursive: true });
    await expect(chromeProfileFiles.prepare(dir)).rejects.toThrow(/EISDIR/);
  });

  it("leave no other files behind, also after a crash halfway", async () => {
    await mkdir(join(dir, "Default"));
    await writeFile(`${file}.baton`, "{ half");
    await chromeProfileFiles.prepare(dir);
    expect(await readdir(join(dir, "Default"))).toEqual(["Preferences"]);
  });
});
