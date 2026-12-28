/**
 * `baton link [dir]`: makes `@thirailabs/baton` importable in an automations folder by linking
 * `<dir>/node_modules/@thirailabs/baton` to an installed baton. Automations then always use the baton that runs
 * them, and an update needs no reinstall in each folder.
 */
import { lstat, mkdir, readFile, readlink, realpath, rm, symlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

export const PACKAGE_NAME = "@thirailabs/baton";

export type LinkResult = { link: string; target: string; previous: string | null; warnings: string[] };

/**
 * Links `dir`'s `node_modules/@thirailabs/baton` to `packageDir`. An earlier link is replaced; a real installed copy
 * isn't (the user removes it, so nothing they installed disappears silently).
 */
export async function linkPackage(dir: string, packageDir: string): Promise<LinkResult> {
  const folder = resolve(dir);
  const manifest = await readFile(join(folder, "package.json"), "utf8").catch(() => null);
  if (manifest === null) throw new Error(`${folder} has no package.json: run this in your automations folder`);
  const own = await readFile(join(packageDir, "package.json"), "utf8").catch(() => null);
  if (own === null || (JSON.parse(own) as { name?: unknown }).name !== PACKAGE_NAME)
    throw new Error(`${packageDir} isn't an installed ${PACKAGE_NAME}`);

  const link = join(folder, "node_modules", PACKAGE_NAME);
  const existing = await lstat(link).catch(() => null);
  let previous: string | null = null;
  if (existing?.isSymbolicLink()) {
    previous = await readlink(link);
    await rm(link);
  } else if (existing) {
    throw new Error(`${link} is an installed copy, not a link: remove it first (npm/pnpm uninstall ${PACKAGE_NAME})`);
  }
  await mkdir(dirname(link), { recursive: true });
  await symlink(packageDir, link, "dir");

  const warnings: string[] = [];
  const deps = JSON.parse(manifest) as Record<string, Record<string, string> | undefined>;
  for (const field of ["dependencies", "devDependencies", "optionalDependencies"])
    if (deps[field]?.[PACKAGE_NAME] !== undefined)
      warnings.push(`package.json lists ${PACKAGE_NAME} in ${field}: npm/pnpm install will replace the link; remove it from there`);
  return { link, target: packageDir, previous, warnings };
}

/**
 * Paths of an installed baton that stay the same across updates, when it's installed with Nix: the user's profile
 * (`nix profile add`), their NixOS per-user packages, and the system's.
 */
export const stableInstallPaths = (env: NodeJS.ProcessEnv): string[] => [
  ...(env.HOME ? [join(env.HOME, ".nix-profile/lib/node_modules", PACKAGE_NAME)] : []),
  ...(env.USER ? [join("/etc/profiles/per-user", env.USER, "lib/node_modules", PACKAGE_NAME)] : []),
  join("/run/current-system/sw/lib/node_modules", PACKAGE_NAME),
];

/**
 * The baton to link to: `BATON_PACKAGE` when set; else a stable install path that leads to the running baton (so the
 * link survives updates); else the running baton itself (a checkout, or another kind of install).
 */
export async function packageToLink(
  env: NodeJS.ProcessEnv,
  running: string,
  resolvePath: (path: string) => Promise<string> = realpath,
): Promise<string> {
  if (env.BATON_PACKAGE) return env.BATON_PACKAGE;
  const target = await resolvePath(running).catch(() => running);
  for (const path of stableInstallPaths(env)) {
    if ((await resolvePath(path).catch(() => null)) === target) return path;
  }
  return running;
}
