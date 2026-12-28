/**
 * Tests baton the way it's installed: either builds the Nix package (`nix build`, from the files git tracks), packs and
 * installs the npm tarball into a temporary prefix (`--npm`), or tests an already-installed prefix passed on the command
 * line. Links `@thirailabs/baton` into an empty automations folder with `baton link` (zod and @types/node come from the
 * npm registry), type-checks automations against the package's types, then uses the installed `baton`: init, serve, the
 * web UI, a basic automation, and the `upload-listing` example through a CLI takeover and resume. Needs Chrome and Xvfb
 * (and Nix when not using `--npm` or an installed path). Exit code 1 if a check fails.
 *
 *   pnpm release:test                 # Nix package
 *   pnpm release:test --npm           # build, npm pack, verify tarball, npm install -g --prefix
 *   pnpm release:test <installed dir> # an already-installed baton, e.g. ./result
 */
import { type ChildProcess, execFile, execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startFixtureSite } from "@baton/fixture-site";
import { freePort } from "@baton/server";
import { buildPackAndInstall, npmEnv } from "./release-npm.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PASSWORD = "a long password";

const args = process.argv.slice(2);
const useNpm = args.includes("--npm");
const positional = args.filter((a) => a !== "--npm");
if (positional.some((a) => a.startsWith("-")) || (useNpm && positional.length > 0) || positional.length > 1) {
  console.error("usage: pnpm release:test [--npm | <installed-dir>]");
  process.exit(2);
}

const dir = await mkdtemp(join(tmpdir(), "baton-release-"));
const home = join(dir, "home");
let installed = positional[0] ? resolve(positional[0]) : "";
const bin = () => join(installed, "bin/baton");
let server: ChildProcess | null = null;
const profiles: string[] = [];
/**
 * The server starts Xvfb itself and leaves it running on purpose (browsers outlive the server). An `Xvfb` first on
 * the server's PATH records the real one's pid, so the test can stop it afterwards.
 */
const shims = join(dir, "shims");
const xvfbPid = join(dir, "xvfb.pid");
const { BATON_PACKAGE: _batonPackage, ...baseEnv } = process.env;
const env: NodeJS.ProcessEnv = { ...baseEnv, BATON_HOME: home, PATH: `${shims}:${process.env.PATH ?? ""}` };
const site = await startFixtureSite();

function step(name: string) {
  console.log(`· ${name}`);
}
/**
 * Runs the installed `baton`; its output, also when it exits with an error (`run --wait` exits 4 on a takeover).
 * Asynchronous: the test site is served from this process, so a blocking call would leave the browser waiting on it.
 */
function baton(argv: string[], opts: { input?: string; env?: Record<string, string> } = {}): Promise<string> {
  return new Promise((done, fail) => {
    const child = execFile(bin(), argv, { cwd: dir, env: { ...env, ...opts.env }, encoding: "utf8" }, (e, stdout, stderr) => {
      if (!e || (argv[0] === "run" && stdout.trim())) done(stdout);
      else fail(new Error(`baton ${argv.join(" ")} failed: ${stderr.trim() || e.message}`));
    });
    child.stdin?.end(opts.input);
  });
}

async function stopChild(child: ChildProcess, timeoutMs = 3_000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((done) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
      done();
    }, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      done();
    });
    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      done();
    }
  });
}

try {
  await mkdir(shims);
  await writeFile(join(shims, "Xvfb"), `#!/bin/sh\necho $$ > ${xvfbPid}\nPATH=${process.env.PATH ?? ""} exec Xvfb "$@"\n`, { mode: 0o755 });

  if (useNpm) {
    const result = await buildPackAndInstall({ root: ROOT, tempDir: dir, step });
    installed = result.installed;
  } else if (!installed) {
    step("nix build");
    installed = execFileSync("nix", ["build", "--no-link", "--print-out-paths", `${ROOT}#default`], { encoding: "utf8" }).trim();
  }

  step("an automations folder: zod and @types/node installed, baton linked");
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: "release-check", private: true, type: "module" }));
  execFileSync("npm", ["install", "--silent", "--no-audit", "--no-fund", "zod@^4", "@types/node@^24"], {
    cwd: dir,
    env: npmEnv(dir, baseEnv),
    stdio: "inherit",
  });
  const linked = await baton(["link"]);
  if (!linked.includes("node_modules/@thirailabs/baton")) throw new Error(`baton link printed ${linked}`);

  step("type-check automations against the installed package");
  await writeFile(
    join(dir, "visit.ts"),
    `import { defineAutomation, seconds, type InputOf } from "@thirailabs/baton";
import { z } from "zod";

const automation = defineAutomation({
  name: "visit",
  input: z.object({ site: z.url(), title: z.string() }),
  state: z.object({ typed: z.string().default("") }),
  pace: "brisk",
  screens: { tour: { find: (page) => page.getByRole("dialog", { name: "Welcome tour" }), close: "Escape" } },
  start: "signIn",
  steps: {
    signIn: async ({ page, input }) => {
      page.setDefaultTimeout(seconds(10));
      await page.goto(new URL("/login", input.site).href);
      await page.getByLabel("Username").fill("demo");
      await page.getByLabel("Password").fill("demo123");
      await page.getByRole("button", { name: "Sign in" }).click();
      await page.waitForURL("**/dashboard");
      return "type";
    },
    type: async ({ page, input, state, type }) => {
      await page.goto(new URL("/listings/new", input.site).href);
      await type(page.getByLabel("Title", { exact: true }), input.title);
      state.typed = await page.getByLabel("Title", { exact: true }).inputValue();
      return "done";
    },
  },
  result: (state) => ({ typed: state.typed }),
});
export default automation;
export const sample: InputOf<typeof automation> = { site: "http://127.0.0.1", title: "x" };
`,
  );
  await cp(join(ROOT, "examples/upload-listing/upload-listing.ts"), join(dir, "upload-listing.ts"));
  await writeFile(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "es2024",
        module: "nodenext",
        moduleResolution: "nodenext",
        strict: true,
        noEmit: true,
        allowImportingTsExtensions: true,
        lib: ["esnext", "dom"],
        types: ["node"],
      },
      include: ["visit.ts", "upload-listing.ts"],
    }),
  );
  execFileSync(join(ROOT, "node_modules/.bin/tsc"), ["-p", dir], { stdio: "inherit" });

  step("baton --help and init");
  if (!(await baton(["--help"])).includes("baton <command>")) throw new Error("baton --help didn't print the usage");
  const port = await freePort();
  await baton(["init", "--home", home, "--yes", "--password-stdin", "--port", String(port)], { input: PASSWORD });

  step("baton serve, the socket and the web UI");
  server = spawn(bin(), ["serve", "--home", home], { cwd: dir, env, stdio: "inherit" });
  const deadline = Date.now() + 20_000;
  while (!existsSync(join(home, "baton.sock"))) {
    if (Date.now() > deadline) throw new Error("baton serve didn't open its socket within 20 s");
    await new Promise((r) => setTimeout(r, 200));
  }
  const status = JSON.parse(await baton(["status", "--json"])) as { version: string };
  const expected = JSON.parse(await readFile(join(installed, "lib/node_modules/@thirailabs/baton/package.json"), "utf8")).version as string;
  if (status.version !== expected) throw new Error(`the server says version ${status.version}, the package is ${expected}`);
  const page = await fetch(`http://127.0.0.1:${port}/`);
  if (!page.ok || !(await page.text()).includes('id="root"')) throw new Error(`the web UI isn't served (${page.status})`);

  step("an automation added and run in a real browser");
  await baton(["group", "create", "team"]);
  await baton(["profile", "create", "acct-a", "--group", "team"]);
  profiles.push("acct-a");
  await baton(["automation", "add", join(dir, "visit.ts")]);
  const run = JSON.parse(
    await baton([
      "run",
      "visit",
      "--profile",
      "acct-a",
      "--input",
      JSON.stringify({ site: site.url, title: "From the package" }),
      "--wait",
      "--json",
    ]),
  ) as { status: string; result: unknown; reason: string | null };
  if (run.status !== "done" || JSON.stringify(run.result) !== JSON.stringify({ typed: "From the package" }))
    throw new Error(`the run ended ${run.status}${run.reason ? ` (${run.reason})` : ""} with ${JSON.stringify(run.result)}`);

  step("upload-listing: takeover on sign-in, claim and sign in via CLI, resume to done");
  await baton(["profile", "create", "acct-b", "--group", "team"]);
  profiles.push("acct-b");
  await baton(["automation", "add", join(dir, "upload-listing.ts")]);
  const stopped = JSON.parse(
    await baton([
      "run",
      "upload-listing",
      "--profile",
      "acct-b",
      "--input",
      JSON.stringify({ site: site.url, listings: [{ title: "Brass lamp", price: 450, category: "Home > Decor" }] }),
      "--wait",
      "--json",
    ]),
  ) as { id: string; status: string; reason: string | null };
  if (stopped.status !== "needs_takeover") {
    throw new Error(`expected upload-listing to stop for takeover, got ${stopped.status}${stopped.reason ? ` (${stopped.reason})` : ""}`);
  }

  const { claimId } = JSON.parse(await baton(["takeover", "claim", stopped.id, "--as", "release-test", "--json"])) as {
    claimId: string;
  };
  const claimEnv = { BATON_CLAIM: claimId };
  await baton(["page", "fill", stopped.id, "demo", "--label", "Username"], { env: claimEnv });
  await baton(["page", "fill", stopped.id, "demo123", "--label", "Password"], { env: claimEnv });
  await baton(["page", "click", stopped.id, "--role", "button", "--name", "Sign in"], { env: claimEnv });
  await baton(["page", "eval", stopped.id, 'await page.waitForURL("**/dashboard"); return page.url();'], { env: claimEnv });
  await baton(["resume", stopped.id], { env: claimEnv });

  const runDeadline = Date.now() + 60_000;
  let finished: { status: string; result: { created?: string[] } | null; reason: string | null } | null = null;
  while (Date.now() < runDeadline) {
    const current = JSON.parse(await baton(["runs", "show", stopped.id, "--json"])) as {
      status: string;
      result: { created?: string[] } | null;
      reason: string | null;
    };
    if (current.status !== "queued" && current.status !== "running") {
      finished = current;
      break;
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  if (!finished) throw new Error("upload-listing did not finish within 60 s after resume");
  if (finished.status !== "done" || !finished.result?.created?.length) {
    throw new Error(
      `upload-listing ended ${finished.status}${finished.reason ? ` (${finished.reason})` : ""} with ${JSON.stringify(finished.result)}`,
    );
  }
  const listings = site.state().listings;
  if (!listings.some((l) => l.title === "Brass lamp" && l.price === 450)) {
    throw new Error(`expected listing "Brass lamp" on the test site, found ${JSON.stringify(listings)}`);
  }

  console.log("release check passed");
} catch (e) {
  console.error(`release check failed: ${(e as Error).message}`);
  process.exitCode = 1;
} finally {
  // Close browsers through the server first: browsers outlive the server on purpose.
  if (server) {
    for (const profile of profiles) {
      await baton(["profile", "close", profile, "--force"]).catch(() => undefined);
    }
    await stopChild(server);
  }
  for (const file of [join(home, "watchdog.pid"), xvfbPid]) {
    const pid = Number(await readFile(file, "utf8").catch(() => "0"));
    if (pid > 0) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // already gone
      }
    }
  }
  await site.stop();
  await rm(dir, { recursive: true, force: true });
}
