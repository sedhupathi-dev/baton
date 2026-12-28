/**
 * End-to-end verification of `docker/Dockerfile` and `docker/compose.yaml` using Docker or Podman.
 * Builds the image, runs the compose stack with an isolated project name, port, volume and read-only automations
 * folder, verifies security boundaries (non-root, PID 1 init, 0700 data volume, loopback-only port, no web claim
 * before `baton init`, Chromium sandbox from `/proc`), runs the `upload-listing` takeover/resume story via CLI,
 * and proves profiles, runs, settings and Chrome's profile lock survive `compose stop` -> `down` -> `up`.
 *
 *   pnpm docker:test
 */
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { createConnection, createServer, type Server as TcpServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startFixtureSite } from "@baton/fixture-site";
import { freePort } from "@baton/server";
import { checkChromeSandbox, detectContainerRuntime, nonLoopbackAddresses, type ProcEntry } from "./docker-test-helpers.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const COMPOSE_FILE = join(ROOT, "docker/compose.yaml");
const DOCKERFILE = join(ROOT, "docker/Dockerfile");
const IMAGE_TAG = "baton-test-image";
const PASSWORD = "a long password";

function step(name: string) {
  console.log(`· ${name}`);
}

function commandExists(cmd: string, args: string[]): boolean {
  try {
    execFileSync(cmd, args, { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function runCmd(
  cmd: string,
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; allowExitCodes?: number[] } = {},
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((done, fail) => {
    const child = execFile(
      cmd,
      args,
      { cwd: opts.cwd ?? ROOT, env: opts.env ?? process.env, encoding: "utf8", maxBuffer: 20 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (!err) {
          done({ stdout, stderr, code: 0 });
          return;
        }
        const code = typeof err.code === "number" ? err.code : 1;
        if (opts.allowExitCodes?.includes(code)) {
          done({ stdout, stderr, code });
          return;
        }
        fail(new Error(`${cmd} ${args.join(" ")} failed (exit ${code}): ${stderr.trim() || stdout.trim() || err.message}`));
      },
    );
    if (opts.input !== undefined) child.stdin?.end(opts.input);
    else child.stdin?.end();
  });
}

/** Forwards TCP connections from `listenHost:<ephemeral>` to `127.0.0.1:<targetPort>` so the container can reach the host fixture site. */
function startTcpForwarder(listenHost: string, targetPort: number): Promise<{ port: number; stop: () => Promise<void> }> {
  return new Promise((done, fail) => {
    const server: TcpServer = createServer((client) => {
      const upstream = createConnection({ host: "127.0.0.1", port: targetPort });
      client.pipe(upstream);
      upstream.pipe(client);
      client.on("error", () => upstream.destroy());
      upstream.on("error", () => client.destroy());
    });
    server.once("error", fail);
    server.listen(0, listenHost, () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close();
        fail(new Error("TCP forwarder has no port"));
        return;
      }
      done({
        port: addr.port,
        stop: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

/** Resolves true if a TCP connection to `host:port` succeeds; false if refused/unreachable within `timeoutMs`. */
function isPortReachable(host: string, port: number, timeoutMs = 1500): Promise<boolean> {
  return new Promise((done) => {
    const socket = createConnection({ host, port });
    const finish = (reachable: boolean) => {
      socket.destroy();
      done(reachable);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

async function waitForHealth(port: number, timeoutMs = 30_000): Promise<{ ok: boolean; version: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return (await res.json()) as { ok: boolean; version: string };
    } catch {
      // not ready yet
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`baton container did not answer /api/health on 127.0.0.1:${port} within ${timeoutMs / 1000}s`);
}

let runtime: ReturnType<typeof detectContainerRuntime>;
try {
  runtime = detectContainerRuntime(commandExists);
} catch (e) {
  console.error(`docker:test failed: ${(e as Error).message}`);
  process.exit(1);
}

const suffix = randomBytes(4).toString("hex");
const project = `baton-test-${suffix}`;
const automationsDir = await mkdtemp(join(tmpdir(), "baton-test-"));
const port = await freePort();
const composeEnv: NodeJS.ProcessEnv = {
  ...process.env,
  BATON_IMAGE: IMAGE_TAG,
  BATON_PORT: String(port),
  BATON_AUTOMATIONS_DIR: automationsDir,
};

const compose = (args: string[]) =>
  runCmd(runtime.compose[0], [...runtime.compose.slice(1), "-p", project, "-f", COMPOSE_FILE, ...args], { env: composeEnv });

async function findContainerId(): Promise<string> {
  const { stdout } = await runCmd(runtime.engine, ["ps", "-q", "--filter", `label=com.docker.compose.project=${project}`]);
  const id = stdout.trim().split(/\r?\n/)[0]?.trim();
  if (!id) throw new Error(`no running container found for project ${project}`);
  return id;
}

async function execIn(
  containerId: string,
  argv: string[],
  opts: { input?: string; env?: Record<string, string>; allowExitCodes?: number[] } = {},
): Promise<string> {
  const envFlags = Object.entries(opts.env ?? {}).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
  const flags = opts.input !== undefined ? ["-i", ...envFlags] : envFlags;
  const res = await runCmd(runtime.engine, ["exec", ...flags, containerId, ...argv], {
    ...(opts.input !== undefined ? { input: opts.input } : {}),
    ...(opts.allowExitCodes ? { allowExitCodes: opts.allowExitCodes } : {}),
  });
  return res.stdout;
}

async function batonIn(containerId: string, argv: string[], opts: { input?: string; env?: Record<string, string> } = {}): Promise<string> {
  return execIn(containerId, ["baton", ...argv], {
    ...opts,
    ...(argv[0] === "run" ? { allowExitCodes: [4] } : {}),
  });
}

async function readContainerProc(containerId: string): Promise<ProcEntry[]> {
  const script = `
    import { readdirSync, readFileSync } from "node:fs";
    const out = [];
    for (const name of readdirSync("/proc")) {
      if (!/^\\d+$/.test(name)) continue;
      try {
        const cmdline = readFileSync(\`/proc/\${name}/cmdline\`, "utf8").replaceAll("\\0", " ").trim();
        const status = readFileSync(\`/proc/\${name}/status\`, "utf8");
        out.push({ pid: Number(name), cmdline, status });
      } catch {}
    }
    console.log(JSON.stringify(out));
  `;
  const stdout = await execIn(containerId, ["node", "-e", script]);
  return JSON.parse(stdout) as ProcEntry[];
}

async function inspectImageId(tag: string): Promise<string | null> {
  const res = await runCmd(runtime.engine, ["image", "inspect", "-f", "{{.Id}}", tag], { allowExitCodes: [1, 125] });
  if (res.code !== 0) return null;
  return res.stdout.trim() || null;
}

const site = await startFixtureSite();
let forwarder: { port: number; stop: () => Promise<void> } | null = null;
let startedCompose = false;

try {
  const expectedVersion = (JSON.parse(await readFile(join(ROOT, "packages/baton/package.json"), "utf8")) as { version: string }).version;

  step(`build image (${runtime.engine})`);
  const previousImageId = await inspectImageId(IMAGE_TAG);
  const buildArgs = ["build", ...(runtime.engine === "podman" ? ["--format", "docker"] : []), "-f", DOCKERFILE, "-t", IMAGE_TAG, ROOT];
  await runCmd(runtime.engine, buildArgs);
  const builtImageId = await inspectImageId(IMAGE_TAG);
  if (previousImageId && builtImageId && previousImageId !== builtImageId) {
    await runCmd(runtime.engine, ["rmi", previousImageId], { allowExitCodes: [0, 1, 2, 125] }).catch(() => undefined);
  }

  step("prepare read-only automations folder and start compose stack");
  await chmod(automationsDir, 0o755);
  await cp(join(ROOT, "examples/upload-listing/upload-listing.ts"), join(automationsDir, "upload-listing.ts"));
  await chmod(join(automationsDir, "upload-listing.ts"), 0o644);
  startedCompose = true;
  await compose(["up", "-d"]);

  const health = await waitForHealth(port);
  if (!health.ok || health.version !== expectedVersion) {
    throw new Error(`unexpected /api/health response: ${JSON.stringify(health)} (expected version ${expectedVersion})`);
  }
  const containerId = await findContainerId();

  step("check non-root user, PID 1 init, /data permissions, and read-only automations mount");
  const uid = (await execIn(containerId, ["id", "-u"])).trim();
  if (uid === "0") throw new Error("container is running as root (uid 0)");
  const pid1 = (await execIn(containerId, ["sh", "-c", 'tr "\\0" " " < /proc/1/cmdline'])).trim();
  if (!pid1.includes("tini")) throw new Error(`expected tini as PID 1, got: ${pid1}`);
  const dataStat = (await execIn(containerId, ["stat", "-c", "%u %a", "/data"])).trim();
  if (dataStat !== `${uid} 700`) throw new Error(`expected /data to be owned by uid ${uid} mode 700, got: ${dataStat}`);
  const roCheck = await runCmd(runtime.engine, ["exec", containerId, "sh", "-c", "touch /automations/.write-check 2>/dev/null"], {
    allowExitCodes: [1, 2],
  });
  if (roCheck.code === 0) throw new Error("/automations is writable; expected read-only mount");

  step("check published port is unreachable on non-loopback host addresses");
  const hostAddrs = nonLoopbackAddresses(networkInterfaces());
  const allOther = [...hostAddrs.ipv4, ...hostAddrs.ipv6];
  if (allOther.length === 0) throw new Error("could not find any non-loopback host address to verify port isolation");
  for (const addr of allOther) {
    if (await isPortReachable(addr, port)) {
      throw new Error(`port ${port} is reachable on non-loopback address ${addr}`);
    }
  }

  step("check web sign-in is blocked before baton init, then set password with baton init");
  const preSession = (await (await fetch(`http://127.0.0.1:${port}/api/session`)).json()) as { signedIn: boolean };
  if (preSession.signedIn) throw new Error("expected signedIn=false before baton init");
  const preLogin = await fetch(`http://127.0.0.1:${port}/api/session`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-baton-ui": "1" },
    body: JSON.stringify({ password: PASSWORD }),
  });
  if (preLogin.status !== 403) {
    throw new Error(`expected 403 on POST /api/session before baton init, got ${preLogin.status}`);
  }
  const preStatus = await fetch(`http://127.0.0.1:${port}/api/status`);
  if (preStatus.status !== 401) {
    throw new Error(`expected 401 on GET /api/status without sign-in, got ${preStatus.status}`);
  }

  await batonIn(containerId, ["init", "--yes", "--password-stdin"], { input: PASSWORD });
  const loginRes = await fetch(`http://127.0.0.1:${port}/api/session`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-baton-ui": "1" },
    body: JSON.stringify({ password: PASSWORD }),
  });
  if (!loginRes.ok) throw new Error(`POST /api/session failed after baton init (${loginRes.status})`);
  const cookie = loginRes.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("POST /api/session did not set a session cookie");
  const authedStatus = await fetch(`http://127.0.0.1:${port}/api/status`, { headers: { cookie } });
  if (!authedStatus.ok) throw new Error(`GET /api/status with session cookie failed (${authedStatus.status})`);
  const uiRes = await fetch(`http://127.0.0.1:${port}/`);
  if (!uiRes.ok || !(await uiRes.text()).includes('id="root"')) {
    throw new Error(`web UI was not served (${uiRes.status})`);
  }

  step("upload-listing: takeover, Chromium /proc sandbox check, CLI claim & page commands, resume to done");
  const hostIp = hostAddrs.ipv4[0];
  if (!hostIp) throw new Error("no non-loopback IPv4 address found for fixture site forwarding");
  const sitePort = Number(new URL(site.url).port);
  forwarder = await startTcpForwarder(hostIp, sitePort);
  const containerSiteUrl = `http://${hostIp}:${forwarder.port}`;

  await batonIn(containerId, ["group", "create", "team"]);
  await batonIn(containerId, ["profile", "create", "acct-a", "--group", "team"]);
  await batonIn(containerId, ["automation", "add", "/automations/upload-listing.ts"]);

  const stopped = JSON.parse(
    await batonIn(containerId, [
      "run",
      "upload-listing",
      "--profile",
      "acct-a",
      "--input",
      JSON.stringify({ site: containerSiteUrl, listings: [{ title: "Brass lamp", price: 450, category: "Home > Decor" }] }),
      "--wait",
      "--json",
    ]),
  ) as { id: string; status: string; reason: string | null };
  if (stopped.status !== "needs_takeover") {
    throw new Error(`expected upload-listing to stop for takeover, got ${stopped.status}${stopped.reason ? ` (${stopped.reason})` : ""}`);
  }

  const sandbox = checkChromeSandbox(await readContainerProc(containerId));
  console.log(
    `  chromium sandbox verified from /proc: ${sandbox.sandboxedRenderers}/${sandbox.rendererCount} renderer(s) with Seccomp_filters>=${sandbox.minRendererSeccompFilters} (PID 1=${sandbox.pid1SeccompFilters}) + PID namespace`,
  );

  const { claimId } = JSON.parse(await batonIn(containerId, ["takeover", "claim", stopped.id, "--as", "docker-test", "--json"])) as {
    claimId: string;
  };
  const claimEnv = { BATON_CLAIM: claimId };
  await batonIn(containerId, ["page", "fill", stopped.id, "demo", "--label", "Username"], { env: claimEnv });
  await batonIn(containerId, ["page", "fill", stopped.id, "demo123", "--label", "Password"], { env: claimEnv });
  await batonIn(containerId, ["page", "click", stopped.id, "--role", "button", "--name", "Sign in"], { env: claimEnv });
  await batonIn(containerId, ["page", "eval", stopped.id, 'await page.waitForURL("**/dashboard"); return page.url();'], { env: claimEnv });
  await batonIn(containerId, ["resume", stopped.id], { env: claimEnv });

  const runDeadline = Date.now() + 60_000;
  let finished: { status: string; result: { created?: string[] } | null; reason: string | null } | null = null;
  while (Date.now() < runDeadline) {
    const current = JSON.parse(await batonIn(containerId, ["runs", "show", stopped.id, "--json"])) as {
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

  step("fresh cookie + queued run + compose stop -> down -> up: verify cookie, queue isolation, data, and Chrome lock survival");
  await batonIn(containerId, ["config", "set", "idleCloseMin=22", "maxBrowsers=1"]);
  await batonIn(containerId, ["profile", "create", "acct-b", "--group", "team"]);
  const beforeTakeover = JSON.parse(
    await batonIn(containerId, ["takeover", "start", "acct-a", "--url", "http://127.0.0.1:4700/", "--as", "docker-test", "--json"]),
  ) as { run?: { id: string }; id?: string; claimId?: string; claim?: string };
  const beforeRunId = beforeTakeover.run?.id ?? beforeTakeover.id;
  const beforeClaim = beforeTakeover.claimId ?? beforeTakeover.claim;
  if (!beforeRunId || !beforeClaim) throw new Error(`unexpected takeover start output: ${JSON.stringify(beforeTakeover)}`);
  await batonIn(
    containerId,
    [
      "page",
      "eval",
      beforeRunId,
      'await page.evaluate(() => { document.cookie = "probe=1; max-age=9999999; path=/"; }); return await page.evaluate(() => document.cookie);',
    ],
    {
      env: { BATON_CLAIM: beforeClaim },
    },
  );
  // Queue a second run on acct-b while acct-a holds the only browser slot; stopping must not launch acct-b's browser.
  const queuedRun = JSON.parse(
    await batonIn(containerId, [
      "run",
      "upload-listing",
      "--profile",
      "acct-b",
      "--input",
      JSON.stringify({ site: containerSiteUrl, listings: [{ title: "Wall clock", price: 120, category: "Home > Decor" }] }),
      "--json",
    ]),
  ) as { id: string; status: string };
  if (queuedRun.status !== "queued") {
    throw new Error(`expected acct-b run to be queued while acct-a holds the only slot, got ${queuedRun.status}`);
  }
  const oldHostname = (await execIn(containerId, ["hostname"])).trim();

  // Immediately stop without waiting: baton must cleanly close Chrome so the fresh cookie is flushed to disk,
  // without starting the queued acct-b run or logging any error/stack trace.
  await compose(["stop"]);
  const stopLogs = (await runCmd(runtime.engine, ["logs", containerId])).stderr;
  if (/error while|driver has already been destroyed|Error:/i.test(stopLogs)) {
    throw new Error(`unexpected error in container logs during stop:\n${stopLogs}`);
  }
  await compose(["down"]);
  await compose(["up", "-d"]);
  await waitForHealth(port);
  const newContainerId = await findContainerId();
  const newHostname = (await execIn(newContainerId, ["hostname"])).trim();
  if (newHostname === oldHostname) {
    throw new Error(`expected a new container hostname after down/up, still got ${newHostname}`);
  }

  const eventsAfterRestart = JSON.parse(await batonIn(newContainerId, ["events", "--limit", "30", "--json"])) as Array<{
    type: string;
    subject: string | null;
  }>;
  if (eventsAfterRestart.some((e) => e.type === "browser.gone" && e.subject === "acct-b")) {
    throw new Error(`acct-b browser was started during stop and ended up browser.gone: ${JSON.stringify(eventsAfterRestart)}`);
  }
  // Stop the queued/recovered acct-b run and restore maxBrowsers=2 so acct-a can open cleanly to verify the cookie.
  await batonIn(newContainerId, ["runs", "stop", queuedRun.id]).catch(() => undefined);
  await batonIn(newContainerId, ["profile", "close", "acct-b", "--force"]).catch(() => undefined);
  await batonIn(newContainerId, ["config", "set", "maxBrowsers=2"]);

  const profiles = JSON.parse(await batonIn(newContainerId, ["profile", "list", "--json"])) as Array<{ name: string }>;
  if (!profiles.some((p) => p.name === "acct-a")) throw new Error("profile acct-a did not survive container replacement");

  const survivedRun = JSON.parse(await batonIn(newContainerId, ["runs", "show", stopped.id, "--json"])) as { status: string };
  if (survivedRun.status !== "done") throw new Error(`run ${stopped.id} did not survive container replacement (got ${survivedRun.status})`);

  const settings = JSON.parse(await batonIn(newContainerId, ["config", "get", "--json"])) as { effective: { idleCloseMin: number } };
  if (settings.effective.idleCloseMin !== 22) {
    throw new Error(`setting idleCloseMin=22 did not survive container replacement (got ${settings.effective.idleCloseMin})`);
  }

  const relogin = await fetch(`http://127.0.0.1:${port}/api/session`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-baton-ui": "1" },
    body: JSON.stringify({ password: PASSWORD }),
  });
  if (!relogin.ok) throw new Error(`admin password did not survive container replacement (${relogin.status})`);

  // Open acct-a in the new container (different hostname) and verify the fresh cookie survived the immediate stop.
  const afterTakeover = JSON.parse(
    await batonIn(newContainerId, ["takeover", "start", "acct-a", "--url", "http://127.0.0.1:4700/", "--as", "docker-test", "--json"]),
  ) as { run?: { id: string }; id?: string; claimId?: string; claim?: string };
  const afterRunId = afterTakeover.run?.id ?? afterTakeover.id;
  const afterClaim = afterTakeover.claimId ?? afterTakeover.claim;
  if (!afterRunId || !afterClaim) throw new Error(`unexpected takeover start output after restart: ${JSON.stringify(afterTakeover)}`);
  const cookieAfter = await batonIn(newContainerId, ["page", "eval", afterRunId, "return await page.evaluate(() => document.cookie);"], {
    env: { BATON_CLAIM: afterClaim },
  });
  if (!cookieAfter.includes("probe=1")) {
    throw new Error(`fresh cookie did not survive immediate compose stop -> down -> up (got: ${JSON.stringify(cookieAfter.trim())})`);
  }
  await batonIn(newContainerId, ["profile", "close", "acct-a", "--force"]);

  console.log("docker test passed");
} catch (e) {
  console.error(`docker test failed: ${(e as Error).message}`);
  process.exitCode = 1;
} finally {
  if (forwarder) await forwarder.stop().catch(() => undefined);
  await site.stop().catch(() => undefined);
  if (startedCompose) {
    await compose(["down", "-v"]).catch(() => undefined);
    // podman-compose 1.0.6 leaves the project network behind after `down -v`.
    await runCmd(runtime.engine, ["network", "rm", `${project}_default`], { allowExitCodes: [0, 1, 125] }).catch(() => undefined);
  }
  await rm(automationsDir, { recursive: true, force: true });
}
