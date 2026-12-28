/**
 * Builds the release package, packs it with `npm pack`, verifies the tarball contents, and installs it into a
 * temporary prefix with `npm install -g --prefix`. Never publishes and never touches `~/.npmrc` or the global npm
 * folder.
 */
import { execFileSync } from "node:child_process";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, posix, resolve } from "node:path";

/** Top-level files allowed directly in the packed package. */
const ALLOWED_EXACT_FILES = new Set(["package.json", "README.md", "LICENSE", "COMMERCIAL-LICENSE.md"]);

/** Directory prefixes whose files are allowed in the packed package (subject to exclusions below). */
const ALLOWED_PREFIXES = ["dist/", "web/"];

/** Files that must exist in every valid release tarball. */
const REQUIRED_FILES = [
  "package.json",
  "README.md",
  "LICENSE",
  "COMMERCIAL-LICENSE.md",
  "dist/bin.js",
  "dist/index.js",
  "dist/index.d.ts",
  "web/index.html",
];

/** Environment for `npm` commands so they stay inside `tempDir` and never touch `~/.npmrc` or the global cache. */
export function npmEnv(tempDir: string, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    npm_config_cache: join(tempDir, "npm-cache"),
    npm_config_userconfig: join(tempDir, "npmrc"),
    npm_config_update_notifier: "false",
    npm_config_audit: "false",
    npm_config_fund: "false",
  };
}

/** Checks whether one relative path (POSIX-separated, relative to `package/`) is allowed in the release tarball. */
export function isAllowedTarballPath(relPath: string): { ok: true } | { ok: false; reason: string } {
  if (!relPath || relPath.startsWith("/") || relPath.split("/").includes("..")) {
    return { ok: false, reason: "invalid path" };
  }
  if (/\.map$/i.test(relPath)) return { ok: false, reason: "source map" };
  if (/(^|\/)(__tests__|testing)\//.test(relPath) || /\.(test|spec)\.[^/]+$/i.test(relPath)) {
    return { ok: false, reason: "test file" };
  }
  if (/(^|\/)\.env(\.|$)/i.test(relPath)) return { ok: false, reason: "env file" };
  if (ALLOWED_EXACT_FILES.has(relPath)) return { ok: true };
  if (ALLOWED_PREFIXES.some((prefix) => relPath.startsWith(prefix))) return { ok: true };
  return { ok: false, reason: "not in allowed paths" };
}

/** Validates the full list of file paths in the packed tarball. Returns human-readable errors (empty = valid). */
export function checkTarballFiles(files: readonly string[]): string[] {
  const errors: string[] = [];
  const present = new Set<string>();
  for (const raw of files) {
    const file = raw.replaceAll("\\", "/");
    present.add(file);
    const check = isAllowedTarballPath(file);
    if (!check.ok) errors.push(`unexpected file in tarball (${check.reason}): ${file}`);
  }
  for (const required of REQUIRED_FILES) {
    if (!present.has(required)) errors.push(`missing required file in tarball: ${required}`);
  }
  return errors;
}

/** Scans file contents for any text naming the build machine's folders (e.g. repo root or home directory). */
export function checkForbiddenText(
  files: ReadonlyArray<{ path: string; content: Buffer | string }>,
  forbiddenPaths: readonly string[],
): string[] {
  const needles = [...new Set(forbiddenPaths.map((p) => resolve(p).replace(/\/+$/, "")).filter((p) => p.length > 1))];
  if (needles.length === 0) return [];
  const buffers = needles.map((needle) => ({ needle, bytes: Buffer.from(needle, "utf8") }));
  const errors: string[] = [];
  for (const file of files) {
    const buf = typeof file.content === "string" ? Buffer.from(file.content, "utf8") : file.content;
    for (const { needle, bytes } of buffers) {
      if (buf.includes(bytes)) errors.push(`tarball file ${file.path} contains build machine path: ${needle}`);
    }
  }
  return errors;
}

/** Lists all regular files inside `dir`, returning POSIX relative paths sorted lexicographically. */
async function listFilesRecursive(dir: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const rel = prefix ? posix.join(prefix, entry.name) : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFilesRecursive(full, rel)));
    } else {
      files.push(rel);
    }
  }
  return files.sort();
}

/**
 * Inspects a packed `.tgz` file: checks tar entry paths, allowed file list, `"private": true` in `package.json`,
 * and that no file mentions the build machine's folders.
 */
export async function verifyTarball(
  tarballPath: string,
  { tempDir, forbiddenPaths }: { tempDir: string; forbiddenPaths: readonly string[] },
): Promise<void> {
  const tarEntries = execFileSync("tar", ["-tzf", tarballPath], { encoding: "utf8" })
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (const entry of tarEntries) {
    if (!entry.startsWith("package/") || entry.split("/").includes("..")) {
      throw new Error(`tarball entry escapes package/: ${entry}`);
    }
  }

  const inspectDir = join(tempDir, "inspect");
  await mkdir(inspectDir, { recursive: true });
  execFileSync("tar", ["-xzf", tarballPath, "-C", inspectDir]);

  const pkgDir = join(inspectDir, "package");
  const files = await listFilesRecursive(pkgDir);
  const errors = checkTarballFiles(files);

  if (files.includes("package.json")) {
    const manifest = JSON.parse(await readFile(join(pkgDir, "package.json"), "utf8")) as { private?: unknown };
    if (manifest.private !== true) errors.push(`tarball package.json must keep "private": true`);
  }

  const contents = await Promise.all(files.map(async (rel) => ({ path: rel, content: await readFile(join(pkgDir, rel)) })));
  errors.push(...checkForbiddenText(contents, forbiddenPaths));

  if (errors.length > 0) {
    throw new Error(`tarball verification failed:\n${errors.map((e) => `  - ${e}`).join("\n")}`);
  }
}

export type NpmInstallOptions = {
  root: string;
  tempDir: string;
  step: (name: string) => void;
};

/**
 * Builds the release into `tempDir/pkg`, packs it into `tempDir/pack`, verifies the `.tgz`, and installs it with
 * `npm install -g --prefix tempDir/prefix`. Returns the installed prefix directory and tarball path.
 */
export async function buildPackAndInstall({ root, tempDir, step }: NpmInstallOptions): Promise<{ installed: string; tarball: string }> {
  const buildDir = join(tempDir, "pkg");
  const packDir = join(tempDir, "pack");
  const prefix = join(tempDir, "prefix");
  await mkdir(packDir, { recursive: true });
  await mkdir(prefix, { recursive: true });
  const env = npmEnv(tempDir);

  step("release:build");
  execFileSync(process.execPath, [join(root, "scripts/release-build.ts"), buildDir], { cwd: root, stdio: "inherit" });

  step("npm pack");
  const packOut = execFileSync("npm", ["pack", "--silent", "--pack-destination", packDir], {
    cwd: buildDir,
    env,
    encoding: "utf8",
  });
  const tgzName = packOut
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1);
  if (!tgzName?.endsWith(".tgz")) throw new Error(`npm pack did not return a .tgz filename (got: ${JSON.stringify(packOut)})`);
  const tarball = join(packDir, tgzName);

  step("verify packed tarball");
  await verifyTarball(tarball, { tempDir, forbiddenPaths: [root, homedir()] });

  step("npm install -g --prefix");
  execFileSync("npm", ["install", "-g", "--prefix", prefix, "--silent", "--no-audit", "--no-fund", tarball], {
    cwd: tempDir,
    env,
    stdio: "inherit",
  });

  return { installed: prefix, tarball };
}
