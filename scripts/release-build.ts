/**
 * Builds the package `@thirailabs/baton` into `release/`: the internal packages bundled into plain JavaScript
 * (Node doesn't strip TypeScript inside node_modules), the built web UI, the type declarations automation files
 * need, the licence, and a package.json whose dependencies are the third-party packages the bundles import. It isn't
 * published to npm yet; the Nix flake installs it.
 *
 *   pnpm release:build            # then: pnpm release:test
 */
import { execFileSync } from "node:child_process";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Plugin } from "rolldown";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = process.argv[2] ? resolve(process.argv[2]) : join(ROOT, "release");
const DIST = join(OUT, "dist");

type Manifest = {
  name: string;
  version: string;
  description?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};
const manifest = async (dir: string): Promise<Manifest> => JSON.parse(await readFile(join(ROOT, dir, "package.json"), "utf8"));

/** The internal packages that go into the bundles; everything else they import is a dependency of the release. */
const INTERNAL = ["shared", "sdk", "server", "mcp", "cli", "baton"];

/**
 * Files the server starts or serves by path, next to its own sources. In the release, every bundle sits in `dist/`
 * and the web UI in `web/`, so these paths change. Each one must be found, or the build fails.
 */
const PATHS: { file: string; from: string; to: string }[] = [
  { file: "packages/server/src/runs/processes.ts", from: '"./runner/main.ts"', to: '"./runner.js"' },
  { file: "packages/server/src/browser/watchdog.ts", from: '"./watchdog-main.ts"', to: '"./watchdog.js"' },
  { file: "packages/server/src/app.ts", from: '"../../web/dist/"', to: '"../web/"' },
];

function releasePaths(): Plugin {
  const seen = new Set<string>();
  return {
    name: "release-paths",
    transform(code, id) {
      const rel = relative(ROOT, id);
      let out = code;
      for (const p of PATHS.filter((x) => x.file === rel)) {
        if (!out.includes(p.from)) throw new Error(`${rel} no longer contains ${p.from}: update PATHS in release-build.ts`);
        out = out.replaceAll(p.from, p.to);
        seen.add(`${p.file} ${p.from}`);
      }
      return out === code ? null : out;
    },
    buildEnd() {
      for (const p of PATHS) if (!seen.has(`${p.file} ${p.from}`)) throw new Error(`${p.file} wasn't bundled: update PATHS`);
    },
  };
}

/** The third-party packages the internal ones depend on, with the version ranges they ask for. */
async function thirdParty(): Promise<Record<string, string>> {
  const deps: Record<string, string> = {};
  for (const dir of INTERNAL) {
    for (const [name, range] of Object.entries((await manifest(`packages/${dir}`)).dependencies ?? {})) {
      if (name.startsWith("@baton/") || name === "@thirailabs/baton") continue;
      if (deps[name] && deps[name] !== range) throw new Error(`${name}: packages ask for ${deps[name]} and ${range}; make them agree`);
      deps[name] = range;
    }
  }
  return Object.fromEntries(Object.entries(deps).sort(([a], [b]) => a.localeCompare(b)));
}

/** Type declarations of the SDK and what it uses from shared, with imports that work from inside the package. */
async function declarations() {
  execFileSync("pnpm", ["exec", "tsc", "-b", "packages/sdk"], { cwd: ROOT, stdio: "inherit" });
  const types = join(DIST, "types");
  for (const pkg of ["sdk", "shared"]) await cp(join(ROOT, "packages", pkg, "dist/types"), join(types, pkg), { recursive: true });
  const files = (await readdir(types, { recursive: true }))
    .filter((f) => f.endsWith(".d.ts") && !f.endsWith(".test.d.ts"))
    .map((f) => join(types, f));
  for (const file of files) {
    let text = await readFile(file, "utf8");
    text = text.replace(/(from\s+["'])(\.{1,2}\/[^"']+)\.ts(["'])/g, "$1$2.js$3");
    const toShared = relative(dirname(file), join(types, "shared")) || ".";
    text = text.replace(/(from\s+["'])@baton\/shared(\/[\w-]+)?(["'])/g, (_m, a: string, sub: string | undefined, b: string) => {
      const target = sub ? { "/socket": "socket-fetch", "/terminal": "terminal", "/cli-config": "cli-config" }[sub] : "index";
      if (!target) throw new Error(`${file} imports @baton/shared${sub}, which the release doesn't map`);
      return `${a}${toShared.startsWith(".") ? toShared : `./${toShared}`}/${target}.js${b}`;
    });
    if (/(from\s+|import\()["']@baton\//.test(text)) throw new Error(`${file} still imports an internal package`);
    await writeFile(file, text.replace(/\n\/\/# sourceMappingURL=.*$/m, ""));
  }
  for (const extra of (await readdir(types, { recursive: true })).filter((f) => f.endsWith(".map") || f.endsWith(".test.d.ts")))
    await rm(join(types, extra));
  await writeFile(join(DIST, "index.d.ts"), 'export * from "./types/sdk/index.js";\n');
}

await rm(OUT, { recursive: true, force: true });
await mkdir(DIST, { recursive: true });

execFileSync("pnpm", ["-C", "packages/web", "build"], { cwd: ROOT, stdio: "inherit" });
await cp(join(ROOT, "packages/web/dist"), join(OUT, "web"), { recursive: true });

const dependencies = await thirdParty();
await build({
  cwd: ROOT,
  input: {
    index: "packages/baton/src/index.ts",
    bin: "packages/baton/src/bin.ts",
    runner: "packages/server/src/runs/runner/main.ts",
    watchdog: "packages/server/src/browser/watchdog-main.ts",
  },
  platform: "node",
  external: (id) => id.startsWith("node:") || Object.keys(dependencies).some((d) => id === d || id.startsWith(`${d}/`)),
  plugins: [releasePaths()],
  output: { dir: DIST, format: "esm", entryFileNames: "[name].js", chunkFileNames: "[name]-[hash].js" },
});
await declarations();

const own = await manifest("packages/baton");
const pkg = {
  name: own.name,
  version: own.version,
  description: own.description,
  private: true,
  license: "BUSL-1.1",
  type: "module",
  engines: { node: ">=24" },
  os: ["linux"],
  bin: { baton: "./dist/bin.js" },
  exports: { ".": { types: "./dist/index.d.ts", default: "./dist/index.js" } },
  files: ["dist", "web", "LICENSE", "COMMERCIAL-LICENSE.md", "README.md"],
  dependencies,
};
for (const f of ["LICENSE", "COMMERCIAL-LICENSE.md"]) await cp(join(ROOT, f), join(OUT, f));
await cp(join(ROOT, "packages/baton/README.md"), join(OUT, "README.md"));
await writeFile(join(OUT, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
console.log(`built ${pkg.name}@${pkg.version} in ${relative(ROOT, OUT)}/`);
