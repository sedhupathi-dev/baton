/**
 * Development: `baton serve` restarting when a file changes (node --watch), and the web UI on Vite with live reload,
 * proxying /api to that server. Data lives in BATON_HOME (default: .baton/ in this repo, gitignored); the first time,
 * `baton init` asks for the admin password. Ctrl+C stops both.
 *
 *   pnpm dev              # BATON_HOME=/path pnpm dev
 */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";

const root = resolve(import.meta.dirname, "..");
const home = process.env.BATON_HOME ?? join(root, ".baton");
const bin = join(root, "packages/baton/src/bin.ts");
const env = { ...process.env, BATON_HOME: home };
const DEFAULT_PORT = 4700;

if (!existsSync(join(home, "server.json"))) {
  console.log(`[dev] first run: setting up ${home}`);
  const init = spawn(process.execPath, [bin, "init", "--host", "127.0.0.1", "--port", String(DEFAULT_PORT)], { env, stdio: "inherit" });
  const code = await new Promise<number | null>((done) => init.on("exit", done));
  if (code !== 0) process.exit(code ?? 1);
}
const { port } = z.object({ port: z.int() }).parse(JSON.parse(await readFile(join(home, "server.json"), "utf8")));

/** Runs a child with its output lines prefixed, so the two streams stay readable. */
function start(name: string, cmd: string, args: string[], extraEnv: Record<string, string> = {}): ChildProcess {
  const child = spawn(cmd, args, { cwd: root, env: { ...env, FORCE_COLOR: "1", ...extraEnv }, stdio: ["ignore", "pipe", "pipe"] });
  const prefix = (stream: NodeJS.WritableStream) => (chunk: Buffer) => {
    for (const line of chunk.toString().split("\n")) if (line) stream.write(`[${name}] ${line}\n`);
  };
  child.stdout?.on("data", prefix(process.stdout));
  child.stderr?.on("data", prefix(process.stderr));
  return child;
}

const children = [
  start("serve", process.execPath, ["--watch", "--watch-preserve-output", bin, "serve"]),
  start("web", "pnpm", ["-C", "packages/web", "dev"], { BATON_DEV_API: `http://127.0.0.1:${port}` }),
];
console.log(`[dev] server on http://127.0.0.1:${port} (data in ${home}); open the web UI at the address Vite prints`);

let stopping = false;
const stop = (code: number) => {
  if (stopping) return;
  stopping = true;
  for (const c of children) c.kill("SIGTERM");
  process.exitCode = code;
};
process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));
// One of them ending on its own (a crash, a port in use) stops the other too.
for (const c of children) c.on("exit", (code) => stop(code ?? 1));
