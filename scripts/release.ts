/**
 * Cuts a release on `main`: sets the version everywhere it's written down, runs `pnpm verify` and `pnpm release:test`
 * (which builds the Nix package, so a stale dependency hash fails here), then commits "Version X.Y.Z" and tags
 * `vX.Y.Z` (annotated). It pushes nothing: see docs/releasing.md for the rest.
 *
 *   pnpm release 0.1.3 "what changed" [--trailer "Key: value"]
 *
 * If a step fails, the version edits are undone and nothing is committed.
 */
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

/** Files the version is written in, and how to change each one. */
const PACKAGE_JSON = "packages/baton/package.json";
const VERSION_TS = "packages/shared/src/version.ts";

const git = (...args: string[]) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
const run = (cmd: string, args: string[]) => execFileSync(cmd, args, { cwd: ROOT, stdio: "inherit" });

function fail(message: string): never {
  console.error(`release: ${message}`);
  process.exit(1);
}

function parseVersion(v: string): [number, number, number] {
  const m = SEMVER.exec(v);
  if (!m) fail(`"${v}" isn't a version like 0.1.3`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function newer(a: string, b: string): boolean {
  const [x, y] = [parseVersion(a), parseVersion(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}

/** Replaces `from` with `to` in a file, and fails when `from` isn't there (the file changed shape: fix this script). */
async function replaceIn(file: string, from: string, to: string): Promise<void> {
  const path = join(ROOT, file);
  const text = await readFile(path, "utf8");
  const next = text.replace(from, to);
  if (next === text) throw new Error(`${file}: didn't find ${String(from)}`);
  await writeFile(path, next);
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { trailer: { type: "string", multiple: true } },
  });
  const [version, note] = positionals;
  if (!version || !note || positionals.length > 2) fail('usage: pnpm release <X.Y.Z> "what changed" [--trailer "…"]');
  parseVersion(version);
  const tag = `v${version}`;

  if (git("branch", "--show-current") !== "main") fail("release from main (fast-forward it first)");
  if (git("status", "--porcelain")) fail("the working tree has changes; commit or stash them first");
  if (git("tag", "--list", tag)) fail(`${tag} already exists`);
  const current = (JSON.parse(await readFile(join(ROOT, PACKAGE_JSON), "utf8")) as { version: string }).version;
  if (!newer(version, current)) fail(`${version} isn't newer than the current ${current}`);

  console.log(`release: ${current} → ${version}`);
  const files = [PACKAGE_JSON, VERSION_TS];
  try {
    await replaceIn(PACKAGE_JSON, `"version": "${current}"`, `"version": "${version}"`);
    await replaceIn(VERSION_TS, `BATON_VERSION = "${current}"`, `BATON_VERSION = "${version}"`);
    run("pnpm", ["verify"]);
    run("pnpm", ["release:test"]);
  } catch (error) {
    git("checkout", "--", ...files);
    fail(`stopped, the version edits are undone (${error instanceof Error ? error.message : String(error)})`);
  }

  git("add", ...files);
  const trailers = (values.trailer ?? []).flatMap((t) => ["--trailer", t]);
  git("commit", "-q", "-m", `Version ${version}`, "-m", note, ...trailers);
  git("tag", "-a", tag, "-m", `baton ${version}`);
  console.log(`release: committed and tagged ${tag}. Next: git push origin main ${tag} (then deploy: docs/releasing.md)`);
}

await main();
