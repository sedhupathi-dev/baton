import { lstat, mkdir, mkdtemp, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { linkPackage, PACKAGE_NAME, packageToLink } from "./link.ts";

let root: string;
let pkg: string;
let folder: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "baton-link-"));
  pkg = join(root, "install");
  folder = join(root, "automations");
  await mkdir(pkg);
  await mkdir(folder);
  await writeFile(join(pkg, "package.json"), JSON.stringify({ name: PACKAGE_NAME, version: "1.2.3" }));
  await writeFile(join(folder, "package.json"), JSON.stringify({ name: "automations", private: true }));
});
afterEach(() => rm(root, { recursive: true, force: true }));

const linkPath = () => join(folder, "node_modules", PACKAGE_NAME);

describe("linkPackage", () => {
  it("links node_modules/@thirailabs/baton to the install, creating the folders", async () => {
    const result = await linkPackage(folder, pkg);
    expect(result).toEqual({ link: linkPath(), target: pkg, previous: null, warnings: [] });
    expect(await readlink(linkPath())).toBe(pkg);
  });

  it("replaces an earlier link and says where it pointed", async () => {
    const old = join(root, "old");
    await mkdir(join(folder, "node_modules", "@thirailabs"), { recursive: true });
    await symlink(old, linkPath());
    const result = await linkPackage(folder, pkg);
    expect(result.previous).toBe(old);
    expect(await readlink(linkPath())).toBe(pkg);
  });

  it("refuses to replace an installed copy", async () => {
    await mkdir(linkPath(), { recursive: true });
    await expect(linkPackage(folder, pkg)).rejects.toThrow(/installed copy, not a link/);
    expect((await lstat(linkPath())).isDirectory()).toBe(true);
  });

  it("needs a package.json in the folder", async () => {
    await rm(join(folder, "package.json"));
    await expect(linkPackage(folder, pkg)).rejects.toThrow(/has no package.json/);
  });

  it("checks that the target is baton", async () => {
    await writeFile(join(pkg, "package.json"), JSON.stringify({ name: "something-else" }));
    await expect(linkPackage(folder, pkg)).rejects.toThrow(/isn't an installed @thirailabs\/baton/);
    await expect(linkPackage(folder, join(root, "missing"))).rejects.toThrow(/isn't an installed/);
  });

  it("warns when package.json lists the package, since an install would replace the link", async () => {
    await writeFile(join(folder, "package.json"), JSON.stringify({ name: "a", dependencies: { [PACKAGE_NAME]: "^0.1.0" } }));
    const { warnings } = await linkPackage(folder, pkg);
    expect(warnings).toEqual([expect.stringContaining("in dependencies")]);
  });
});

describe("packageToLink", () => {
  const store = "/nix/store/abc-baton-0.1.1/lib/node_modules/@thirailabs/baton";
  const profile = "/home/alice/.nix-profile/lib/node_modules/@thirailabs/baton";
  const system = "/run/current-system/sw/lib/node_modules/@thirailabs/baton";
  const resolving =
    (links: Record<string, string>) =>
    async (path: string): Promise<string> => {
      const to = links[path] ?? (path === store ? store : undefined);
      if (to === undefined) throw new Error(`ENOENT ${path}`);
      return to;
    };

  it("uses BATON_PACKAGE when set", async () => {
    expect(await packageToLink({ BATON_PACKAGE: "/stable/path", HOME: "/home/alice" }, store, resolving({}))).toBe("/stable/path");
  });

  it("finds the stable path of a Nix install that leads to the running baton", async () => {
    expect(await packageToLink({ HOME: "/home/alice" }, store, resolving({ [profile]: store }))).toBe(profile);
    expect(await packageToLink({ HOME: "/home/alice" }, store, resolving({ [system]: store }))).toBe(system);
  });

  it("ignores a stable path that leads to another baton (an older install)", async () => {
    expect(await packageToLink({ HOME: "/home/alice" }, store, resolving({ [profile]: "/nix/store/old-baton" }))).toBe(store);
  });

  it("falls back to the running baton (a checkout)", async () => {
    expect(await packageToLink({ HOME: "/home/alice" }, "/src/baton/packages/baton", async (p) => p)).toBe("/src/baton/packages/baton");
  });
});
